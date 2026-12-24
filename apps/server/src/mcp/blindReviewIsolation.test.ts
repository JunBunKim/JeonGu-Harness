import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadManagementService as TM } from "../orchestration-v2/ThreadManagementService.ts";
import { resolveBlindReviewPolicy } from "./blindReviewIsolation.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ReviewHandoff from "./ReviewHandoff.ts";
import { readThread as readThreadAccess, threadNotFound } from "./threadAccess.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const ISO = "2026-12-20T00:00:00.000Z";
const [projectId, instanceId] = [ProjectId.make("p:br"), ProviderInstanceId.make("codex")];
const ms = { instanceId, model: "gpt-5.4" } as const;
const u = { createdBy: "user", creationSource: "web" } as const;
const m = { runtimeMode: "full-access", interactionMode: "default", modelSelection: ms } as const;
const cb = { projectId, ...m, ...u, branch: null, worktreePath: process.cwd() } as const;
const dm = { type: "start_immediately" } as const;
const mb = { ...u, modelSelection: ms, attachments: [], dispatchMode: dm } as const;
const db = { ...m, createdBy: "agent", creationSource: "mcp" } as const;
const [cid, mid, tid] = [CommandId.make, MessageId.make, ThreadId.make];
const scopeOf = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("e"),
  requestNamespace: threadId,
  thread: { threadId, providerInstanceId: instanceId, providerSessionId: threadId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});
const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
const i2 = ProviderInstanceId.make("codex2");
const ad = (instanceId: ProviderInstanceId) =>
  McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model: ms.model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns,
  });
const adapterRegistry = ProviderAdapterRegistry.layerFromAdapters([ad(instanceId), ad(i2)]);
const cfg = { name: "br", adapterRegistry, runEffectWorker: true };
const base = McpToolkitSupport.makeMcpTestBaseLayer(cfg);
const handlers = McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer);
const layer = Layer.mergeAll(
  OrchestratorMcpService.layer,
  handlers.pipe(Layer.provideMerge(ReviewHandoff.layer)),
).pipe(Layer.provideMerge(base));

it.effect("persists delegatedRole, isolates blind review subagents, and fails closed", () =>
  Effect.gen(function* () {
    const { dispatch: d } = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const toolkit = yield* ThreadToolkit;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'BR', ${process.cwd()}, '[]', ${ISO}, ${ISO})`;
    const done = (id: ThreadId) =>
      sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${ISO}, payload_json = json_set(payload_json, '$.status', 'completed', '$.completedAt', ${ISO}) WHERE thread_id = ${id}`;
    const turn = (threadId: ThreadId, k: string, text: string, fin = true, extra = {}) => {
      const a = { commandId: cid(`m:${k}`), threadId, messageId: mid(k), text, ...mb, ...extra };
      return d({ type: "message.dispatch", ...a }).pipe(
        Effect.andThen(worker.drain()),
        Effect.andThen(fin ? done(threadId) : Effect.void),
        Effect.andThen(store.getThreadProjection(threadId)),
        Effect.map((x) => x.runs.at(-1)!),
      );
    };
    const mk = (id: ThreadId, title: string, text: string) => {
      const c = { commandId: cid(id), threadId: id, title, ...cb };
      return d({ type: "thread.create", ...c }).pipe(Effect.andThen(turn(id, id, text)));
    };
    const fk = (src: ThreadId, dst: ThreadId, runId: RunId, title: string, text: string) => {
      const f = { commandId: cid(dst), sourceThreadId: src, targetThreadId: dst, title, ...u };
      return d({ type: "thread.fork", sourcePoint: { type: "run", runId }, ...f }).pipe(
        Effect.andThen(turn(dst, dst, text)),
      );
    };
    const [gp, fsib, unrel] = [tid("mcp:gp"), tid("thread:fsib"), tid("mcp:unrel")];
    const [p, pAlias] = [tid("thread:delegated-task:p%3A1"), tid("thread:delegated-task:p:1")];
    const gpRun = yield* mk(gp, "Grandparent Secret", "GP_SECRET");
    yield* mk(unrel, "Unrelated Thread", "UNRELATED_VISIBLE");
    const pRun1 = yield* fk(gp, p, gpRun.id, "Parent Secret", "PARENT_SECRET");
    const u2 = yield* turn(unrel, "u2", "Sw", true, { modelSelection: { ...ms, instanceId: i2 } });
    const uRef = { parentThreadId: unrel, parentRunId: u2.id, parentNodeId: u2.rootNodeId! };
    const tcr = { commandId: cid("tc"), targetThreadId: p, targetRunId: pRun1.id, ...uRef };
    yield* d({ type: "thread.created.record", ...tcr });
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items SELECT 'ti:fk', thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal + 1, 'fork', status, updated_at, json_set(json_remove(payload_json, '$.targetRunId', '$.targetProviderInstanceId', '$.targetModel'), '$.id', 'ti:fk', '$.type', 'fork', '$.ordinal', ordinal + 1, '$.source', json_object('type', 'node', 'nodeId', node_id)), inline_work_output FROM orchestration_v2_projection_turn_items WHERE thread_id = ${unrel} AND type = 'thread_created'`;
    yield* fk(p, fsib, pRun1.id, "Forked Sibling", "FORKED_SIBLING_OWN");
    const pRun2 = yield* turn(p, "p2", "Parent active", false);
    const pRef = { parentThreadId: p, parentRunId: pRun2.id, parentNodeId: pRun2.rootNodeId! };
    const spawn = (k: string, role: "review" | "implementation", task: string) => {
      const commandId = cid(`d:${k}`);
      const req = { commandId, task, role, ...pRef, ...db };
      return d({ type: "delegated_task.request", ...req }).pipe(
        Effect.andThen(worker.drain()),
        Effect.as(IdAllocator.derive.delegatedTaskThread({ commandId })),
      );
    };
    const rev = yield* spawn("rev", "review", "Rev");
    const sib = yield* spawn("sib", "review", "SIBLING_PRIOR");
    const imp = yield* spawn("imp", "implementation", "Imp");
    yield* Effect.all([done(sib), done(p)]);
    const [rScope, iScope] = [scopeOf(rev), scopeOf(imp)];
    const withRev = Effect.provideService(McpInvocationContext.McpInvocationContext, rScope);
    const r = (id: ThreadId, o: Partial<OrchestratorMcpThreadReadInput> = {}, s = rScope) =>
      mcp.readThread(s, { threadId: id, ...o });
    const w = (id: ThreadId, s = rScope) => mcp.waitForThread(s, { threadId: id, timeoutMs: 1 });
    const deny = <A, R>(e: Effect.Effect<A, OrchestratorMcpFailure, R>) =>
      Effect.flip(e).pipe(Effect.map((x) => expect(x.code).toBe("capability_denied")));
    const denyAll = (id: ThreadId) =>
      Effect.all([deny(r(id)), deny(w(id)), deny(readThreadAccess(id).pipe(withRev))]);
    const allow = (s: McpInvocationContext.McpInvocationScope, id: ThreadId) =>
      Effect.all([r(id, {}, s), w(id, s)]).pipe(
        Effect.map(([a, b]) => expect([a.items.length > 0, b.threadId]).toEqual([true, id])),
      );
    const search = (query: string) =>
      toolkit.handle("t3_thread_search", { query }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        withRev,
        Effect.map((xs) => ((x) => ("matches" in x ? x.matches : []))(xs.at(-1)!.result)),
      );
    const tr = (threadId: ThreadId, s = rScope) =>
      Stream.unwrap(toolkit.handle("t3_thread_transfer", { action: "status", threadId })).pipe(
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, s),
        Effect.map((xs) => ((x) => ("transfers" in x ? x.transfers : []))(xs.at(-1)!.result)),
      );
    const er = (i: ThreadId, s = rScope) => Effect.flip(r(i, {}, s));
    const setParent = (id: ThreadId, parent: ThreadId | null) =>
      sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.lineage.parentThreadId', ${parent}) WHERE thread_id = ${id}`;
    expect((yield* store.getThreadShell(rev))?.lineage.delegatedRole).toBe("review");
    expect((yield* store.getThread(rev)).lineage.delegatedRole).toBe("review");
    const mOf = (id: ThreadId) => turns.find((x) => x.turn.threadId === id)!.turn.message;
    const [rt, it_, dbRev] = [mOf(rev), mOf(imp), yield* store.getThreadProjection(rev)];
    const okNote = (s: string) => [s.includes("not from the user"), s.includes(p)];
    expect([...okNote(rt.text), rt.senderThreadId]).toEqual([true, false, undefined]);
    expect([dbRev.messages[0]?.senderThreadId, it_.senderThreadId]).toEqual([p, p]);
    expect([it_.text.includes(p), dbRev.contextTransfers[0]?.sourceThreadId]).toEqual([true, p]);
    for (const t of [p, gp]) yield* denyAll(t);
    yield* Effect.all([deny(r(pAlias)), deny(readThreadAccess(pAlias).pipe(withRev))]);
    let body = "";
    for (let cur: number | null = -1; cur !== null;) {
      const pg: OrchestratorMcpThreadReadResult = yield* r(fsib, {
        afterPosition: cur,
        limit: 2,
      });
      if (cur === -1)
        expect([pg.items.length, pg.hasMore, pg.nextPosition !== null]).toEqual([0, true, true]);
      body += pg.items.map((x) => x.text ?? "").join("\n");
      cur = pg.hasMore ? pg.nextPosition : null;
    }
    expect([body.includes("FORKED_SIBLING_OWN"), /PARENT_SECRET|GP_SECRET/.test(body)]).toEqual([
      true,
      false,
    ]);
    const act = { view: "activity" as const, limit: 20, maxCharsPerItem: 4000 };
    const [ra, ia] = [yield* r(fsib, act), yield* r(fsib, act, iScope)];
    const [ru, iu] = [yield* r(unrel, act), yield* r(unrel, act, iScope)];
    const h = (x: typeof ra) => x.items.find((i) => i.type === "handoff")?.text ?? "";
    const t = ra.items.map((i) => i.text ?? "").join("\n");
    expect(t.includes("FORKED_SIBLING_OWN") && !/PARENT_SECRET|GP_SECRET/.test(t)).toBe(true);
    expect([!!h(ra), !t.includes(p), h(ia).includes("PARENT_SECRET")]).toEqual([true, true, true]);
    const uv = "UNRELATED_VISIBLE";
    const uM = ru.items.some((i) => i.type === "user_message" && i.text?.includes(uv));
    expect([uM, !!h(ru) && !h(ru).includes(uv), h(iu).includes(uv)]).toEqual([true, true, true]);
    for (const k of ["thread_created", "fork"]) {
      const [a, b] = [ru, iu].map((x) => x.items.find((i) => i.type === k));
      expect([a?.title, a?.text?.includes(p), b?.text?.includes(p)]).toEqual([null, false, true]);
    }
    const meta = (x: typeof ra) => [x.thread.parentThreadId, x.items[0]?.senderThreadId] as const;
    const [nil, rr, sr] = [[null, undefined] as const, yield* r(rev), yield* r(sib)];
    expect([meta(rr), meta(sr), meta(yield* r(imp, {}, iScope))]).toEqual([nil, nil, [p, p]]);
    const l = yield* mcp.listThreads(rScope, { projectId });
    expect([l.threads.some((t) => t.threadId === p || t.threadId === gp), l.total]).toEqual([
      false,
      l.threads.length,
    ]);
    const li = (yield* mcp.listThreads(iScope, { projectId })).threads;
    const sp = (yield* store.getThreadProjection(imp)).contextTransfers[0]?.id;
    const hasP = (yield* tr(imp, iScope)).some((x) => x.sourceThreadId === p && x.id === sp);
    const lp = l.threads.some((x) => x.parentThreadId === p);
    const ip = li.find((x) => x.threadId === imp)?.parentThreadId;
    expect([lp, ip, hasP, yield* tr(rev), yield* tr(sib)]).toEqual([false, p, true, [], []]);
    const [tm, policy] = [yield* TM, yield* resolveBlindReviewPolicy(store, dbRev.thread)];
    const nf = (o = tm, s = rScope) => Effect.flip(threadNotFound(o, s, tid("gp"), "x"));
    const f = (i: ThreadId) => (i === rev ? Effect.fail("e" as never) : tm.getThreadShell(i));
    const hint = (o = tm) => Effect.flip(threadNotFound(o, rScope, tid("unrel"), "x", policy));
    expect((yield* hint({ ...tm, getThreadShell: f })).message).not.toContain(unrel);
    expect((yield* hint()).message).toContain(unrel);
    let anc = 0;
    const gA = (i: ThreadId) => (++anc, tm.getLineageAncestors(i));
    const p2 = Effect.provideService(TM, { ...tm, getLineageAncestors: gA });
    const c1 = (yield* Effect.flip(readThreadAccess(tid("gp")).pipe(withRev, p2))).code;
    const { id: providerTurnId, providerThreadId } = dbRev.providerTurns[0]!;
    const c = yield* store.getProviderControlContext(rev, { providerThreadId, providerTurnId });
    expect([c1, anc, c.thread.lineage.delegatedRole]).toEqual(["thread_not_found", 1, "review"]);
    const misses = [yield* nf(tm, scopeOf(tid("gone"))), yield* nf({ ...tm, getThreadShell: f })];
    for (const x of [...misses, yield* er(tid("gp"))]) expect(x.message).not.toContain(gp);
    expect((yield* er(tid(`thread_${p}`))).message.replace(`thread_${p}`, "")).not.toContain(p);
    expect((yield* er(tid("unrel"))).message).toContain(unrel);
    expect((yield* er(tid("gp"), iScope)).message).toContain(gp);
    for (const q of ["Secret", "PARENT_SECRET", "GP_SECRET"]) expect(yield* search(q)).toEqual([]);
    expect((yield* search("UNRELATED_VISIBLE")).map((x) => x.threadId)).toContain(unrel);
    yield* Effect.all([allow(rScope, sib), allow(rScope, unrel), allow(iScope, p)]);
    const rfk = tid("thread:rfk");
    yield* Effect.all([done(rev), fk(rev, rfk, dbRev.runs[0]!.id, "RF", "RF0")]);
    const r1 = yield* turn(rfk, "rfk", "MERGE_DELTA", true, { ...db, senderThreadId: p });
    const mb0 = { commandId: cid("mb"), sourceThreadId: rfk, targetThreadId: rev, ...u };
    yield* d({ type: "thread.merge_back", sourcePoint: { type: "run", runId: r1.id }, ...mb0 });
    const mt = (yield* turn(rev, "rev2", "After", false), turns.at(-1)!.turn.message.text);
    expect([mt.includes("MERGE_DELTA"), ...okNote(mt)]).toEqual([true, true, false]);
    expect((yield* store.getLineageAncestors(rev, 1)).status).toBe("over_depth");
    yield* sql`INSERT INTO jeongu_review_transfers (environment_id, project_id, origin_thread_id, from_thread_id, to_thread_id, checkout, base_sha, head_sha, anchor_kind, anchor_path, anchor_sha256, rounds_used, state, created_at) VALUES ('e', ${projectId}, 'gone', 'gone', ${p}, 'c', 'b', 'h', 'pickup', 'a', 's', 0, 'revoked', ${ISO})`;
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* sql`DELETE FROM jeongu_review_transfers`;
    yield* setParent(p, null);
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* denyAll(unrel);
    const linkedSender = { environmentId: EnvironmentId.make("e"), threadId: unrel, title: "x" };
    const q = yield* resolveBlindReviewPolicy(store, yield* store.getThreadShell(rev));
    const lm = { createdBy: "agent", creationSource: "provider", linkedSender } as const;
    expect(withMessageSenderNote(lm, "Rev", { hideSenderThreadId: true })).toBe(rt.text);
    expect((yield* er(tid("unrel"))).message.includes(unrel)).toBe(false);
    const rh = h(yield* r(rev, act));
    expect([q.isSenderBlocked(lm), !!rh && !/MERGE_DELTA|rfk/.test(rh)]).toEqual([true, true]);
    yield* Effect.all([setParent(p, gp), setParent(gp, p)]);
    expect((yield* store.getLineageAncestors(rev)).status).toBe("cyclic");
    yield* denyAll(unrel);
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${p}`;
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* denyAll(unrel);
    expect(yield* search("Unrelated")).toEqual([]);
    const selfIds = (yield* mcp.listThreads(rScope, { projectId })).threads.map((t) => t.threadId);
    expect([selfIds, (yield* r(rev)).thread.threadId]).toEqual([[rev], rev]);
    const sl0 = (yield* mcp.listThreads(rScope, { projectId })).threads[0];
    expect([sl0?.parentThreadId ?? null, meta(yield* r(rev)), yield* tr(rev)]).toEqual([
      null,
      nil,
      [],
    ]);
  }).pipe(Effect.provide(layer)),
);
