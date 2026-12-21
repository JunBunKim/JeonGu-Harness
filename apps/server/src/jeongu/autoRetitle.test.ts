import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as C from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
import { getOwnerTitleLock } from "./ownerTitleLock.ts";

const cid = C.CommandId.make;
const mid = C.MessageId.make;
const pid = C.ProjectId.make("project:ar");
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
  environmentId: C.EnvironmentId.make("env:ar"),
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
const decodePub = Schema.decodeUnknownOption(C.OrchestrationV2Command);
const effId = (r: C.RunId) => `effect:command:auto-thread-title:${r}:thread-title.generate`;
const doneCid = (r: C.RunId) => cid(`command:auto-thread-title:${r}:title-complete`);
const lockOf = (t: C.ThreadId) =>
  getOwnerTitleLock(t).pipe(Effect.map((l) => l?.lockedTitle ?? null));
type S = { s: string };
type GenFn = TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
type ROpt = { a?: string; st?: "running"; at?: C.RunAttemptId; tk?: string; sr?: string; em?: 1 };

function makeHarness(genFn?: GenFn, worker = false, auto = true) {
  const db = SqlitePersistence.layerMemory;
  const gen = vi.fn(genFn ?? (() => Effect.succeed({ title: "Auto" })));
  const orch = ProviderReplayHarness.layerWithRegistry(
    { name: "ar" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: db,
      runEffectWorker: worker,
      settings: { autoRetitleThreads: auto },
      textGeneration: { generateThreadTitle: gen },
    },
  );
  const mcp = ThreadMetadataMcp.layer.pipe(Layer.provide(Layer.mergeAll(orch, db, baseLayer)));
  return { layer: Layer.mergeAll(orch, mcp, db, baseLayer), gen };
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
  const auto = (t: C.ThreadId, r: C.OrchestrationV2Run) =>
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
    th: (t: C.ThreadId) => o.getThreadProjection(t).pipe(Effect.map((p) => p.thread)),
    rc: (id: string) =>
      sql<S>`SELECT status s FROM orchestration_command_receipts WHERE command_id = ${id}`.pipe(
        Effect.map((r) => r[0]?.s),
      ),
    meta: (t: C.ThreadId, id: string, title?: string) => {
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
    mcp: (t: C.ThreadId, title?: string) => {
      const a = title
        ? { action: "rename" as const, title }
        : { action: "regenerate_title" as const };
      return mcpSvc.update(scope, { threadId: t, ...a });
    },
    reg: (t: C.ThreadId, requestId: C.CommandId, initiatedBy: "owner" | "agent") =>
      regen.execute({ threadId: t, requestId, kind: { type: "regenerate", initiatedBy } }),
    doneOwner: (t: C.ThreadId, id: string, req: C.CommandId, title: string) =>
      o.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: cid(id),
        threadId: t,
        requestId: req,
        title,
        initiatedBy: "owner",
      }),
    seed: (id: string, title: string, tr?: boolean) => {
      const t = C.ThreadId.make(id);
      const ov = { projectId: pid, title, ...(tr === undefined ? {} : { titleRenamed: tr }) };
      return sink
        .write({ events: [F.threadCreatedEvent(`e:t:${id}`, F.makeThread(t, t0, ov))] })
        .pipe(Effect.as(t));
    },
    addRun: (t: C.ThreadId, id: string, ordinal: number, user: string, opt?: ROpt) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const runId = C.RunId.make(id);
        const st = opt?.em ? "running" : (opt?.st ?? "completed");
        const run = F.makeRun(t, runId, now, {
          ordinal,
          status: st,
          ...(opt?.at ? { activeAttemptId: opt.at } : {}),
        });
        const mk = (m: string, role: "user" | "assistant", text: string, tk?: string) => {
          const ex = tk ? { scheduledTaskId: C.ScheduledTaskId.make(tk) } : {};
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
        const real = outbox.enqueue.bind(outbox);
        const ready = yield* Deferred.make<void>();
        using _ = vi
          .spyOn(outbox, "enqueue")
          .mockImplementation((es) =>
            real(es).pipe(
              Effect.tap(() =>
                es.some((e) => e.id === id) ? Deferred.succeed(ready, undefined) : Effect.void,
              ),
            ),
          );
        const out = yield* eff;
        yield* Deferred.await(ready);
        return out;
      }),
    gateAuto: <E, R>(t: C.ThreadId, r: C.OrchestrationV2Run, paused: Effect.Effect<void, E, R>) =>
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
          const at = C.RunAttemptId.make("att:3");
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
      const pt = C.ProviderThreadId.make("pt:newer");
      yield* TestClock.adjust("5 seconds");
      const at = yield* DateTime.now;
      const ptRow = F.makeProviderThread(t2, pt, at, { lastRunOrdinal: 2 });
      const ev2 = F.providerThreadUpdatedEvent("e:pt:n", ptRow);
      yield* x.gateAuto(t2, r2b, x.sink.write({ events: [ev2] }).pipe(Effect.asVoid));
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
    const err = new C.TextGenerationError({ operation: "generateThreadTitle", detail: "boom" });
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
        effId(C.RunId.make("r:l2")),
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
      const tPre = yield* x.seed("t:pre", "Hand", true);
      assert.isNull(yield* lockOf(tPre));
      assert.equal((yield* Effect.flip(x.mcp(tPre, "No"))).code, "invalid_request");
      assert.equal((yield* Effect.flip(x.mcp(tPre))).code, "invalid_request");
      yield* x.reg(tPre, yield* x.meta(tPre, "c:pre:blk"), "agent");
      const p = yield* x.th(tPre);
      assert.deepEqual([p.title, p.titleRenamed, p.titleRegeneration], ["Hand", true, null]);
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
});
