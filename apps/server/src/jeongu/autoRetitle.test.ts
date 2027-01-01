import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ThreadMetadataMcp from "../mcp/ThreadMetadataMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadTitleRegeneration from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as F from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { getOwnerTitleLock, lockOwnerThreadTitle } from "./ownerTitleLock.ts";

const cid = CommandId.make;
const mid = MessageId.make;
const pid = ProjectId.make("project:ar");
const t0 = DateTime.makeUnsafe(0);
const pubBase = { commandId: "c1", threadId: "t1", requestId: "r1", action: "rename", title: "X" };
const bothRaw = {
  type: "thread.metadata.update",
  commandId: "c:both",
  title: "OwnBoth",
  regenerateTitle: true,
};
const adapter = {
  instanceId: F.TEST_PROVIDER_INSTANCE_ID,
  driver: F.TEST_PROVIDER_DRIVER,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("disabled"),
} as ProviderAdapter.ProviderAdapter["Service"];
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env:ar"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "ar",
  thread: undefined,
  client: undefined,
};
const baseLayer = Layer.mergeAll(
  NodeCrypto.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "ar-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const decodePub = Schema.decodeUnknownOption(OrchestrationV2Command);
const effId = (r: RunId) => `effect:command:auto-thread-title:${r}:thread-title.generate`;
const doneCid = (r: RunId) => cid(`command:auto-thread-title:${r}:title-complete`);
const lockOf = (t: ThreadId) =>
  getOwnerTitleLock(t).pipe(Effect.map((l) => l?.lockedTitle ?? null));
const automationLineage = (
  id: string,
  kind: "workflowStep" | "scheduledTask",
): OrchestrationV2AppThread["lineage"] => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make(id),
  [kind]: true,
});
type S = { s: string };
type GenFn = TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
type ROpt = { a?: string; st?: "running"; at?: RunAttemptId; tk?: string; sr?: string; em?: 1 };

function makeHarness(genFn?: GenFn, worker = false, auto = true) {
  const db = SqlitePersistence.layerMemory;
  const gen = vi.fn(genFn ?? (() => Effect.succeed({ title: "Auto" })));
  const q = Quiescence.makeController();
  const firstReaction = Deferred.makeUnsafe<void>();
  const tracker: Quiescence.QuiescenceTracker = {
    ...q.tracker,
    enqueue: () => {
      // Register the work before waking the waiter, which can resume synchronously.
      const release = q.tracker.enqueue();
      Deferred.doneUnsafe(firstReaction, Exit.void);
      return release;
    },
  };
  const orch = ProviderReplayHarness.layerWithRegistry(
    { name: "ar" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: db,
      runEffectWorker: worker,
      settings: { autoRetitleThreads: auto },
      textGeneration: { generateThreadTitle: gen },
    },
  ).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, tracker)));
  const mcp = ThreadMetadataMcp.layer.pipe(Layer.provide(Layer.mergeAll(orch, db, baseLayer)));
  return {
    layer: Layer.mergeAll(orch, mcp, db, baseLayer),
    gen,
    quiesce: q.awaitIdle,
    awaitFirstReaction: Deferred.await(firstReaction).pipe(Effect.andThen(q.awaitIdle)),
  };
}

const makeOps = Effect.gen(function* () {
  const o = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const mcpSvc = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
  const sql = yield* SqlClient.SqlClient;
  const regen = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
  const ts = "2026-12-20T12:00:00.000Z";
  yield* sql`INSERT OR IGNORE INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${pid}, 'P', '/repo', '[]', ${ts}, ${ts})`;
  const rc = (id: string) =>
    sql<S>`SELECT status s FROM orchestration_command_receipts WHERE command_id = ${id}`.pipe(
      Effect.map((r) => r[0]?.s),
    );
  const auto = (t: ThreadId, r: OrchestrationV2Run) =>
    regen.execute({
      threadId: t,
      requestId: cid(`command:auto-thread-title:${r.id}`),
      kind: { type: "auto", runId: r.id, runOrdinal: r.ordinal },
    });
  return {
    o,
    sink,
    outbox,
    auto,
    th: (t: ThreadId) => o.getThreadProjection(t).pipe(Effect.map((p) => p.thread)),
    rc,
    assertNoop: (id: CommandId) =>
      Effect.gen(function* () {
        const ev = yield* Stream.runCollect(sink.readByCommandId({ commandId: id }));
        assert.deepEqual(
          [yield* rc(id), Array.from(ev).length, (yield* outbox.listByCommandId(id)).length],
          ["accepted", 0, 0],
        );
      }),
    meta: (t: ThreadId, id: string, title?: string) => {
      const m = title ? { title } : { regenerateTitle: true as const };
      const cmd = {
        type: "thread.metadata.update" as const,
        commandId: cid(id),
        threadId: t,
        ...m,
      };
      return ThreadMessageIntake.dispatchCommand(cmd, { managesProviders: true }).pipe(
        Effect.as(cid(id)),
      );
    },
    mcp: (t: ThreadId, title?: string) => {
      const a = title
        ? { action: "rename" as const, title }
        : { action: "regenerate_title" as const };
      return mcpSvc.update(scope, { threadId: t, ...a });
    },
    reg: (t: ThreadId, requestId: CommandId, initiatedBy: "owner" | "agent") =>
      regen.execute({ threadId: t, requestId, kind: { type: "regenerate", initiatedBy } }),
    doneOwner: (t: ThreadId, id: string, req: CommandId, title: string) =>
      o.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: cid(id),
        threadId: t,
        requestId: req,
        title,
        initiatedBy: "owner",
      }),
    seed: (id: string, title: string, tr?: boolean, extra?: Partial<OrchestrationV2AppThread>) => {
      const t = ThreadId.make(id);
      const ov = {
        projectId: pid,
        title,
        ...(tr === undefined ? {} : { titleRenamed: tr }),
        ...extra,
      };
      return sink
        .write({ events: [F.threadCreatedEvent(`e:t:${id}`, F.makeThread(t, t0, ov))] })
        .pipe(Effect.as(t));
    },
    addRun: (t: ThreadId, id: string, ordinal: number, user: string, opt?: ROpt) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const runId = RunId.make(id);
        const st = opt?.em ? "running" : (opt?.st ?? "completed");
        const run = F.makeRun(t, runId, now, {
          ordinal,
          status: st,
          ...(opt?.at ? { activeAttemptId: opt.at } : {}),
        });
        const mk = (m: string, role: "user" | "assistant", text: string, tk?: string) => {
          const ex = tk ? { scheduledTaskId: ScheduledTaskId.make(tk) } : {};
          return F.messageUpdatedEvent(
            `e:${m}`,
            F.makeMessage(t, mid(m), now, { runId, role, text, ...ex }),
          );
        };
        yield* sink.write({
          events: [
            F.runEvent(`e:${id}:c`, "run.created", run, now),
            mk(run.userMessageId, "user", user, opt?.tk),
            ...(opt?.sr ? [mk(`${id}:s`, "user", "Steer leak", opt.sr)] : []),
            ...(opt?.a ? [mk(`${id}:a`, "assistant", opt.a)] : []),
          ],
        });
        if (!opt?.em) return run;
        const done = { ...run, status: "completed" as const, completedAt: now };
        yield* sink.write({ events: [F.runEvent(`e:${id}:u`, "run.updated", done, now)] });
        return done;
      }),
    awaitEnqueued: <A, E, R>(id: string, eff: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const real = outbox.notifyAvailable.bind(outbox);
        const ready = yield* Deferred.make<void>();
        const settle = Effect.gen(function* () {
          if (Option.isSome(yield* outbox.get(id))) yield* Deferred.succeed(ready, undefined);
        }).pipe(Effect.orDie);
        using _ = vi
          .spyOn(outbox, "notifyAvailable")
          .mockImplementation((lanes, count) => Effect.andThen(real(lanes, count), settle));
        const out = yield* eff;
        yield* Deferred.await(ready);
        return out;
      }),
    gateAuto: <E, R>(t: ThreadId, r: OrchestrationV2Run, paused: Effect.Effect<void, E, R>) =>
      Effect.gen(function* () {
        const real = sink.commitCommand.bind(sink);
        const id = doneCid(r.id);
        const [hit, go] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>()]);
        const wait = Deferred.succeed(hit, undefined).pipe(Effect.andThen(Deferred.await(go)));
        using _ = vi
          .spyOn(sink, "commitCommand")
          .mockImplementation((i) =>
            i.commandId === id ? Effect.andThen(wait, real(i)) : real(i),
          );
        const f = yield* Effect.forkChild(auto(t, r));
        yield* Deferred.await(hit);
        yield* paused;
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(f);
        return id;
      }),
    gateAgent: <E, R, A, E2, R2>(
      paused: Effect.Effect<unknown, E, R>,
      call: Effect.Effect<A, E2, R2>,
    ) =>
      Effect.gen(function* () {
        const real = o.dispatch.bind(o);
        const [hit, go] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>()]);
        const wait = Deferred.succeed(hit, undefined).pipe(Effect.andThen(Deferred.await(go)));
        using _ = vi
          .spyOn(o, "dispatch")
          .mockImplementation((cmd) =>
            cmd.type === "thread.title.agent.update" ? Effect.andThen(wait, real(cmd)) : real(cmd),
          );
        const f = yield* Effect.forkChild(Effect.flip(call));
        yield* Deferred.await(hit);
        yield* paused;
        yield* Deferred.succeed(go, undefined);
        return yield* Fiber.join(f);
      }),
    abortReceiptUpdate: <A, E, R>(eff: Effect.Effect<A, E, R>) =>
      sql
        .unsafe(
          "CREATE TEMP TRIGGER t_fail BEFORE UPDATE ON orchestration_command_receipts BEGIN SELECT RAISE(ABORT,'x'); END;",
        )
        .pipe(
          Effect.andThen(Effect.exit(eff)),
          Effect.ensuring(sql.unsafe("DROP TRIGGER IF EXISTS temp.t_fail").pipe(Effect.ignore)),
        ),
  };
});

describe("EventSink-transactional background auto-retitler", () => {
  it.effect("1. real-dispatch commit races and post-mutation transactional rollback", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const x = yield* makeOps;
      const t1 = yield* x.seed("t:r1", "Base", false);
      const r2 = yield* x.addRun(t1, "r:r2", 2, "T2", { a: "A2" });
      const c1 = yield* x.gateAuto(
        t1,
        r2,
        Effect.gen(function* () {
          const at = RunAttemptId.make("att:3");
          const r3 = yield* x.addRun(t1, "r:r3", 3, "T3", { a: "A3", st: "running", at });
          const now = yield* DateTime.now;
          const d = { ...r3, status: "completed" as const, completedAt: now };
          const w = yield* x.sink.writeIfRunCurrent({
            threadId: t1,
            runId: r3.id,
            activeAttemptId: at,
            expectedStatus: "running",
            events: [F.runEvent("e:r3:d", "run.updated", d, now)],
          });
          assert.isTrue(w.committed);
        }),
      );
      const ev1 = yield* Stream.runCollect(x.sink.readByCommandId({ commandId: c1 }));
      assert.equal(yield* x.rc(c1), "accepted");
      assert.equal(Array.from(ev1).length, 0);
      assert.equal((yield* x.outbox.listByCommandId(c1)).length, 0);
      assert.equal((yield* x.th(t1)).title, "Base");
      const t2 = yield* x.seed("t:r2", "Old", false);
      const r2b = yield* x.addRun(t2, "r:r2b", 2, "T2", { a: "A2" });
      const pt = ProviderThreadId.make("pt:newer");
      let at = t0;
      yield* x.gateAuto(
        t2,
        r2b,
        Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          at = yield* DateTime.now;
          const ptRow = F.makeProviderThread(t2, pt, at, { lastRunOrdinal: 2 });
          yield* x.sink.write({ events: [F.providerThreadUpdatedEvent("e:pt:n", ptRow)] });
        }),
      );
      const l = yield* x.th(t2);
      assert.deepEqual([l.title, l.titleRenamed, l.activeProviderThreadId], ["Auto", false, pt]);
      assert.equal(DateTime.toEpochMillis(l.updatedAt), DateTime.toEpochMillis(at));
      const tRb = yield* x.seed("t:rb", "Init", false);
      const rbIns = yield* x.abortReceiptUpdate(x.meta(tRb, "c:rb-lock", "RolledBack"));
      assert.equal(rbIns._tag, "Failure");
      assert.deepEqual([(yield* x.th(tRb)).title, yield* lockOf(tRb)], ["Init", null]);
      assert.isUndefined(yield* x.rc("c:rb-lock"));
      yield* x.meta(tRb, "c:rb-own", "Own");
      const reqRb = yield* x.meta(tRb, "c:rb-arm");
      const rbClr = yield* x.abortReceiptUpdate(x.doneOwner(tRb, "c:rb-clr", reqRb, "Cleared"));
      const rb2 = yield* x.th(tRb);
      assert.equal(rbClr._tag, "Failure");
      assert.equal(rb2.titleRegeneration?.requestId, reqRb);
      assert.deepEqual(
        [rb2.title, yield* lockOf(tRb), yield* x.rc("c:rb-clr")],
        ["Own", "Own", undefined],
      );
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("2. provenance, Blocker #1/#2, delayed MCP races, protection, unlock", () => {
    let mode: "ok" | "fail" | "unchanged" | "fresh" = "ok";
    const titles = { ok: "Auto", unchanged: "Own", fresh: "Fresh" };
    const err = new TextGenerationError({ operation: "generateThreadTitle", detail: "boom" });
    const h = makeHarness(() =>
      mode === "fail" ? Effect.fail(err) : Effect.succeed({ title: titles[mode] }),
    );
    return Effect.gen(function* () {
      const x = yield* makeOps;
      for (const type of ["thread.title.regeneration.complete", "thread.title.agent.update"])
        assert.isTrue(Option.isNone(decodePub({ ...pubBase, type })));
      const t = yield* x.seed("t:life", "New thread");
      yield* x.mcp(t, "Agent pre-turn1");
      assert.equal((yield* x.th(t)).titleRenamed, false);
      yield* x.addRun(t, "r:l1", 1, "T1", { a: "A1" });
      const rl2 = yield* x.awaitEnqueued(
        effId(RunId.make("r:l2")),
        x.addRun(t, "r:l2", 2, "Pivot", { a: "Done", em: 1 }),
      );
      const eff = Option.getOrUndefined(yield* x.outbox.get(effId(rl2.id)));
      assert.deepEqual(eff?.request, {
        type: "thread-title.generate",
        kind: { type: "auto", runId: rl2.id, runOrdinal: 2 },
      });
      assert.isNotOk((yield* x.th(t)).titleRegeneration);
      yield* x.auto(t, rl2);
      const a = yield* x.th(t);
      assert.deepEqual([a.title, a.titleRenamed], ["Auto", false]);
      assert.isUndefined(a.lastTitleRegeneration);
      const l2E = yield* x.outbox.listByCommandId(doneCid(rl2.id));
      assert.isTrue(l2E.some((e) => e.request.type === "provider-session.apply-thread-title"));
      const errReg = yield* x.gateAgent(x.meta(t, "c:race:own", "Own"), x.mcp(t));
      const r = yield* x.th(t);
      assert.equal(errReg.code, "invalid_request");
      assert.deepEqual([r.title, r.titleRegeneration, yield* lockOf(t)], ["Own", null, "Own"]);
      const tDr = yield* x.seed("t:dr", "Init", false);
      const errRen = yield* x.gateAgent(x.meta(tDr, "c:dr:own", "Owner Wins"), x.mcp(tDr, "Late"));
      assert.equal(errRen.code, "invalid_request");
      assert.deepEqual(
        [(yield* x.th(tDr)).title, yield* lockOf(tDr)],
        ["Owner Wins", "Owner Wins"],
      );
      const tPend = yield* x.seed("t:pend", "Pending", false);
      yield* x.meta(tPend, "c:pend");
      assert.equal((yield* Effect.flip(x.mcp(tPend, "Clash"))).code, "invalid_request");
      assert.equal((yield* Effect.flip(x.mcp(tPend))).code, "invalid_request");
      const both = Option.getOrThrow(decodePub({ ...bothRaw, threadId: tPend }));
      yield* ThreadMessageIntake.dispatchCommand(both, { managesProviders: true });
      const b2 = yield* x.th(tPend);
      assert.deepEqual([b2.title, b2.titleRenamed, b2.titleRegeneration], ["OwnBoth", true, null]);
      assert.equal(yield* lockOf(tPend), "OwnBoth");
      const bE = yield* x.outbox.listByCommandId(cid("c:both"));
      assert.isFalse(bE.some((e) => e.request.type === "thread-title.generate"));
      const tPre = yield* x.seed("t:pre", "Handoff", true);
      yield* x.addRun(tPre, "r:pre1", 1, "Posted here", { tk: "task:other" });
      yield* x.mcp(tPre, "Agent Named");
      assert.deepEqual([(yield* x.th(tPre)).title, yield* lockOf(tPre)], ["Agent Named", null]);
      const tWf = yield* x.seed("t:wf", "Kept", true, {
        lineage: automationLineage("t:wf", "workflowStep"),
      });
      const tSch = ThreadId.make("t:sch");
      yield* x.o.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: cid("c:sch:create"),
        threadId: tSch,
        projectId: pid,
        title: "Kept",
        titleRenamed: true,
        modelSelection: { instanceId: F.TEST_PROVIDER_INSTANCE_ID, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        initialMessage: {
          messageId: mid("m:sch"),
          text: "Nightly",
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make("task:own"),
        },
      });
      const calls = h.gen.mock.calls.length;
      for (const own of [tWf, tSch]) {
        assert.equal((yield* Effect.flip(x.mcp(own, "No"))).code, "invalid_request");
        assert.equal((yield* Effect.flip(x.mcp(own))).code, "invalid_request");
        yield* x.reg(own, yield* x.meta(own, `c:${own}:blk`), "agent");
        const p = yield* x.th(own);
        assert.deepEqual([p.title, p.titleRegeneration], ["Kept", null]);
        assert.isUndefined(p.lastTitleRegeneration);
      }
      assert.equal(h.gen.mock.calls.length, calls);
      yield* x.reg(t, yield* x.meta(t, "c:lk:blk"), "agent");
      const lk = yield* x.th(t);
      assert.deepEqual([lk.title, lk.titleRegeneration, yield* lockOf(t)], ["Own", null, "Own"]);
      for (const m of ["fail", "unchanged"] as const) {
        mode = m;
        yield* x.reg(t, yield* x.meta(t, `c:o:${m}`), "owner");
        assert.deepEqual([(yield* x.th(t)).titleRenamed, yield* lockOf(t)], [true, "Own"]);
      }
      mode = "fresh";
      const raced = yield* x.meta(t, "c:o:raced");
      yield* x.meta(t, "c:lock2", "Own2");
      yield* x.doneOwner(t, "c:o:raced:done", raced, "Stale Owner");
      const rEv = yield* Stream.runCollect(
        x.sink.readByCommandId({ commandId: cid("c:o:raced:done") }),
      );
      const st = yield* x.th(t);
      assert.deepEqual([yield* x.rc("c:o:raced:done"), Array.from(rEv).length], ["accepted", 0]);
      assert.equal((yield* x.outbox.listByCommandId(cid("c:o:raced:done"))).length, 0);
      assert.deepEqual([st.title, st.titleRenamed, yield* lockOf(t)], ["Own2", true, "Own2"]);
      yield* x.reg(t, yield* x.meta(t, "c:o:unlock"), "owner");
      const un = yield* x.th(t);
      assert.deepEqual([un.title, un.titleRenamed, yield* lockOf(t)], ["Fresh", false, null]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("3. context bounding, mixed-origin non-supersession, and unchanged no-op", () => {
    const seen: Array<string> = [];
    let nextTitle = "Shifted Topic";
    const h = makeHarness((input) => {
      seen.push(input.message);
      return Effect.succeed({ title: nextTitle, declined: nextTitle === "Title withheld" });
    });
    return Effect.gen(function* () {
      const x = yield* makeOps;
      const tCtx = yield* x.seed("t:ctx", "Initial Topic", false);
      const tCtrl = yield* x.seed("t:ctx-ctrl", "Ctrl", false);
      const now = yield* DateTime.now;
      yield* x.sink.write({
        events: [
          F.messageUpdatedEvent(
            "e:v1:u",
            F.makeMessage(tCtx, mid("m:v1:u"), now, {
              runId: null,
              role: "user",
              text: "V1_USER_LEAK",
            }),
          ),
          F.messageUpdatedEvent(
            "e:v1:a",
            F.makeMessage(tCtx, mid("m:v1:a"), now, {
              runId: null,
              role: "assistant",
              text: "V1_ASST_LEAK",
            }),
          ),
        ],
      });
      yield* x.addRun(tCtx, "r:c1", 1, "T1_KEEP", { a: "A1_KEEP" });
      const rSched = yield* x.addRun(tCtx, "r:c2", 2, "SCHED_USER_LEAK", {
        a: "SCHED_ASST_LEAK",
        tk: "task:standalone",
        em: 1,
      });
      const rMixedPre = yield* x.addRun(tCtx, "r:c3", 3, "MIXED_PRE_USER_LEAK", {
        a: "MIXED_PRE_ASST_LEAK",
        sr: "task:steer-pre",
        em: 1,
      });
      const r4 = yield* x.addRun(tCtx, "r:c4", 4, "T4_KEEP", { a: "A4_KEEP" });
      const rMixedPost = yield* x.addRun(tCtx, "r:c5", 5, "MIXED_POST_USER_LEAK", {
        a: "MIXED_POST_ASST_LEAK",
        sr: "task:steer-post",
        em: 1,
      });
      yield* x.addRun(tCtx, "r:c6", 6, "RUNNING_USER_LEAK", {
        a: "RUNNING_ASST_LEAK",
        st: "running",
      });
      const rCtrl = yield* x.awaitEnqueued(
        effId(RunId.make("r:ctx-ctrl:2")),
        x.addRun(tCtrl, "r:ctx-ctrl:2", 2, "Ctrl2", { a: "AC2", em: 1 }),
      );
      yield* h.quiesce;
      assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rSched.id))));
      assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rMixedPre.id))));
      assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rMixedPost.id))));
      assert.isTrue(Option.isSome(yield* x.outbox.get(effId(rCtrl.id))));
      yield* x.auto(tCtx, r4);
      const after = yield* x.th(tCtx);
      assert.deepEqual([after.title, after.titleRenamed], ["Shifted Topic", false]);
      assert.equal(seen.length, 1);
      const body = seen[0]!;
      for (const keep of ["T1_KEEP", "A1_KEEP", "T4_KEEP", "A4_KEEP"]) {
        assert.include(body, keep);
      }
      for (const leak of [
        "V1_USER_LEAK",
        "V1_ASST_LEAK",
        "SCHED_USER_LEAK",
        "SCHED_ASST_LEAK",
        "MIXED_PRE_USER_LEAK",
        "MIXED_PRE_ASST_LEAK",
        "MIXED_POST_USER_LEAK",
        "MIXED_POST_ASST_LEAK",
        "Steer leak",
        "RUNNING_USER_LEAK",
        "RUNNING_ASST_LEAK",
      ]) {
        assert.notInclude(body, leak);
      }
      yield* x.auto(tCtx, rSched);
      yield* x.auto(tCtx, rMixedPre);
      yield* x.auto(tCtx, rMixedPost);
      assert.equal(seen.length, 1);
      const tNoop = yield* x.seed("t:noop", "Keep Me", false);
      const rNoop = yield* x.addRun(tNoop, "r:noop:2", 2, "NoopTurn", { a: "AN2" });
      for (const same of ["Keep Me", "New thread", "Title withheld"] as const) {
        const beforeCalls = seen.length;
        nextTitle = same;
        yield* x.auto(tNoop, rNoop);
        assert.equal(seen.length, beforeCalls + 1);
        assert.isUndefined(yield* x.rc(doneCid(rNoop.id)));
        assert.equal(
          Array.from(
            yield* Stream.runCollect(x.sink.readByCommandId({ commandId: doneCid(rNoop.id) })),
          ).length,
          0,
        );
        assert.equal((yield* x.outbox.listByCommandId(doneCid(rNoop.id))).length, 0);
        assert.equal((yield* x.th(tNoop)).title, "Keep Me");
      }
      yield* x.o.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: cid("c:noop:direct"),
        threadId: tNoop,
        requestId: cid("req:noop:direct"),
        title: "Keep Me",
        initiatedBy: "system",
        autoRetitle: { expectedTitle: "Keep Me", runId: rNoop.id, runOrdinal: 2 },
      });
      yield* x.assertNoop(cid("c:noop:direct"));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("4. eligibility matrix with eligible control", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const x = yield* makeOps;
      const parent = yield* x.seed("t:m:parent", "Parent", false);
      const tWf = yield* x.seed("t:m:wf", "Step", true, {
        lineage: automationLineage("t:m:wf", "workflowStep"),
      });
      const tSch = yield* x.seed("t:m:sch", "Nightly", true, {
        lineage: automationLineage("t:m:sch", "scheduledTask"),
      });
      const tMoved = yield* x.seed("t:m:moved", "Moved", undefined, { historyOrigin: "v1_import" });
      const tLk = yield* x.seed("t:m:lk", "Init", false);
      yield* lockOwnerThreadTitle({ threadId: tLk, title: "Init", lockedBy: "owner" });
      assert.deepEqual([(yield* x.th(tLk)).titleRenamed, yield* lockOf(tLk)], [false, "Init"]);
      const tArch = yield* x.seed("t:m:arch", "Arch", false, { archivedAt: t0 });
      const tSub = yield* x.seed("t:m:sub", "Sub", false, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      });
      const tSide = yield* x.seed("t:m:side", "Side", false, {
        lineage: {
          parentThreadId: parent,
          relationshipToParent: null,
          rootThreadId: parent,
          sideChat: true,
        },
      });
      const tOk = yield* x.seed("t:m:ok", "Agent started", true);
      const blocked = [
        { t: tWf, id: "r:m:wf", title: "Step" },
        { t: tSch, id: "r:m:sch", title: "Nightly" },
        { t: tMoved, id: "r:m:moved", title: "Moved" },
        { t: tLk, id: "r:m:lk", title: "Init" },
        { t: tArch, id: "r:m:arch", title: "Arch" },
        { t: tSub, id: "r:m:sub", title: "Sub" },
        { t: tSide, id: "r:m:side", title: "Side" },
      ] as const;
      const runs = [];
      for (const b of blocked) {
        runs.push({ ...b, run: yield* x.addRun(b.t, b.id, 2, "Turn2", { a: "A2", em: 1 }) });
      }
      const rFirst = yield* x.addRun(parent, "r:m:first", 1, "Turn1", { a: "A1", em: 1 });
      const rOk1 = yield* x.addRun(tOk, "r:m:ok1", 1, "Turn1", {
        a: "A1",
        em: 1,
        tk: "task:other",
      });
      const rOk2 = yield* x.awaitEnqueued(
        effId(RunId.make("r:m:ok2")),
        x.addRun(tOk, "r:m:ok2", 2, "Turn2", { a: "A2", em: 1 }),
      );
      yield* h.quiesce;
      for (const b of runs) {
        assert.isTrue(Option.isNone(yield* x.outbox.get(effId(b.run.id))));
      }
      assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rFirst.id))));
      assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rOk1.id))));
      assert.isTrue(Option.isSome(yield* x.outbox.get(effId(rOk2.id))));
      for (const b of runs) {
        yield* x.auto(b.t, b.run);
        assert.equal((yield* x.th(b.t)).title, b.title);
      }
      assert.equal(h.gen.mock.calls.length, 0);
      for (const b of runs.filter((entry) => entry.t !== tArch)) {
        const directId = cid(`c:m:direct:${b.id}`);
        yield* x.o.dispatch({
          type: "thread.title.regeneration.complete",
          commandId: directId,
          threadId: b.t,
          requestId: cid(`req:m:direct:${b.id}`),
          title: "Blocked Direct",
          initiatedBy: "system",
          autoRetitle: { expectedTitle: b.title, runId: b.run.id, runOrdinal: 2 },
        });
        yield* x.assertNoop(directId);
        assert.equal((yield* x.th(b.t)).title, b.title);
      }
      yield* x.auto(tOk, rOk2);
      assert.equal(h.gen.mock.calls.length, 1);
      const ok = yield* x.th(tOk);
      assert.deepEqual([ok.title, ok.titleRenamed], ["Auto", false]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "5. EffectWorker Turn 2 vs Turn 3 serialization, soft-delete, and disabled mode",
    () => {
      const t2Started = Deferred.makeUnsafe<void>();
      const t2Release = Deferred.makeUnsafe<void>();
      const t3Started = Deferred.makeUnsafe<void>();
      const delStarted = Deferred.makeUnsafe<void>();
      const delRelease = Deferred.makeUnsafe<void>();
      const h = makeHarness((input) => {
        if (input.message.includes("T3_FINAL")) {
          return Deferred.succeed(t3Started, undefined).pipe(Effect.as({ title: "T3 Final" }));
        }
        if (input.message.includes("T2_PIVOT")) {
          return Deferred.succeed(t2Started, undefined).pipe(
            Effect.andThen(Deferred.await(t2Release)),
            Effect.as({ title: "T2 Stale" }),
          );
        }
        if (input.message.includes("DEL_TURN")) {
          return Deferred.succeed(delStarted, undefined).pipe(
            Effect.andThen(Deferred.await(delRelease)),
            Effect.as({ title: "Ghost Title" }),
          );
        }
        return Effect.succeed({ title: "Fallback" });
      }, true);
      const hDis = makeHarness(() => Effect.succeed({ title: "Disabled Late" }), false, false);
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const x = yield* makeOps;
          const tSer = yield* x.seed("t:ser", "Start", false);
          yield* x.addRun(tSer, "r:s1", 1, "T1", { a: "A1" });
          const r2 = yield* x.addRun(tSer, "r:s2", 2, "T2_PIVOT", { a: "A2", em: 1 });
          yield* Deferred.await(t2Started);
          const r3 = yield* x.awaitEnqueued(
            effId(RunId.make("r:s3")),
            x.addRun(tSer, "r:s3", 3, "T3_FINAL", { a: "A3", em: 1 }),
          );
          const tOther = yield* x.seed("t:other", "Other", false);
          const rOther = yield* x.awaitEnqueued(
            effId(RunId.make("r:o2")),
            x.addRun(tOther, "r:o2", 2, "OTHER_TURN", { a: "AO2", em: 1 }),
          );
          yield* x.outbox.awaitSettled(effId(rOther.id));
          assert.equal((yield* x.th(tOther)).title, "Fallback");
          assert.equal(Option.getOrUndefined(yield* x.outbox.get(effId(r3.id)))?.status, "pending");
          assert.isFalse(yield* Deferred.isDone(t3Started));
          yield* Deferred.succeed(t2Release, undefined);
          yield* x.outbox.awaitSettled(effId(r2.id));
          yield* x.outbox.awaitSettled(effId(r3.id));
          assert.equal(
            Option.getOrUndefined(yield* x.outbox.get(effId(r2.id)))?.status,
            "succeeded",
          );
          assert.equal(
            Option.getOrUndefined(yield* x.outbox.get(effId(r3.id)))?.status,
            "succeeded",
          );
          yield* x.assertNoop(doneCid(r2.id));
          const ser = yield* x.th(tSer);
          assert.deepEqual([ser.title, ser.titleRenamed], ["T3 Final", false]);
          assert.isTrue(
            (yield* x.outbox.listByCommandId(doneCid(r3.id))).some(
              (e) => e.request.type === "provider-session.apply-thread-title",
            ),
          );
          const tDel = yield* x.seed("t:del", "Alive", false);
          const rDel = yield* x.addRun(tDel, "r:d2", 2, "DEL_TURN", { a: "AD2" });
          const fDel = yield* Effect.forkChild(x.auto(tDel, rDel));
          yield* Deferred.await(delStarted);
          yield* x.o.dispatch({ type: "thread.delete", commandId: cid("c:del"), threadId: tDel });
          yield* Deferred.succeed(delRelease, undefined);
          yield* Fiber.join(fDel);
          yield* x.assertNoop(doneCid(rDel.id));
          const del = yield* x.th(tDel);
          assert.equal(del.title, "Alive");
          assert.isNotNull(del.deletedAt);
        }).pipe(Effect.provide(h.layer));
        yield* Effect.gen(function* () {
          const x = yield* makeOps;
          const tDis = yield* x.seed("t:dis", "Stay", false);
          yield* x.addRun(tDis, "r:dis1", 1, "D1", { a: "AD1" });
          const rDis2 = yield* x.addRun(tDis, "r:dis2", 2, "D2", { a: "AD2", em: 1 });
          yield* hDis.awaitFirstReaction;
          assert.isTrue(Option.isNone(yield* x.outbox.get(effId(rDis2.id))));
          yield* x.auto(tDis, rDis2);
          assert.equal(hDis.gen.mock.calls.length, 0);
          const lateId = cid("c:dis:late");
          yield* x.o.dispatch({
            type: "thread.title.regeneration.complete",
            commandId: lateId,
            threadId: tDis,
            requestId: cid("req:dis:late"),
            title: "Disabled Late",
            initiatedBy: "system",
            autoRetitle: { expectedTitle: "Stay", runId: rDis2.id, runOrdinal: 2 },
          });
          yield* x.assertNoop(lateId);
          assert.equal((yield* x.th(tDis)).title, "Stay");
        }).pipe(Effect.provide(hDis.layer));
      });
    },
  );
});
