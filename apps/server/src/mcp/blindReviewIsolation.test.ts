import { expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { readThread as readThreadAccess } from "./threadAccess.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const ISO = "2026-12-20T00:00:00.000Z";
const [projectId, instanceId] = [C.ProjectId.make("p:br"), C.ProviderInstanceId.make("codex")];
const ms = { instanceId, model: "gpt-5.4" } as const;
const u = { createdBy: "user", creationSource: "web" } as const;
const m = { runtimeMode: "full-access", interactionMode: "default", modelSelection: ms } as const;
const cb = { projectId, ...m, ...u, branch: null, worktreePath: null } as const;
const dm = { type: "start_immediately" } as const;
const mb = { ...u, modelSelection: ms, attachments: [], dispatchMode: dm } as const;
const db = { ...m, createdBy: "agent", creationSource: "mcp" } as const;
const [cid, mid, tid] = [C.CommandId.make, C.MessageId.make, C.ThreadId.make];
const scopeOf = (threadId: C.ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: C.EnvironmentId.make("e"),
  requestNamespace: threadId,
  thread: { threadId, providerInstanceId: instanceId, providerSessionId: threadId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});
const adapterRegistry = ProviderAdapterRegistry.layerFromAdapters([
  {
    instanceId,
    driver: C.ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused"),
  },
]);
const base = McpToolkitSupport.makeMcpTestBaseLayer({ name: "br", adapterRegistry });
const handlers = McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer);
const layer = Layer.mergeAll(OrchestratorMcpService.layer, handlers).pipe(Layer.provideMerge(base));

it.effect("persists delegatedRole, isolates blind review subagents, and fails closed", () =>
  Effect.gen(function* () {
    const { dispatch: d } = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const toolkit = yield* ThreadToolkit;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'BR', '/w', '[]', ${ISO}, ${ISO})`;
    const done = (id: C.ThreadId) =>
      sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${ISO}, payload_json = json_set(payload_json, '$.status', 'completed', '$.completedAt', ${ISO}) WHERE thread_id = ${id}`;
    const turn = (threadId: C.ThreadId, k: string, text: string, fin = true) => {
      const a = { commandId: cid(`m:${k}`), threadId, messageId: mid(k), text, ...mb };
      return d({ type: "message.dispatch", ...a }).pipe(
        Effect.andThen(fin ? done(threadId) : Effect.void),
        Effect.andThen(store.getThreadProjection(threadId)),
        Effect.map((x) => x.runs.at(-1)!),
      );
    };
    const mk = (id: C.ThreadId, title: string, text: string) => {
      const c = { commandId: cid(id), threadId: id, title, ...cb };
      return d({ type: "thread.create", ...c }).pipe(Effect.andThen(turn(id, id, text)));
    };
    const fk = (src: C.ThreadId, dst: C.ThreadId, runId: C.RunId, title: string, text: string) => {
      const f = { commandId: cid(dst), sourceThreadId: src, targetThreadId: dst, title, ...u };
      return d({ type: "thread.fork", sourcePoint: { type: "run", runId }, ...f }).pipe(
        Effect.andThen(turn(dst, dst, text)),
      );
    };
    const [gp, fsib, unrel] = [tid("thread:gp"), tid("thread:fsib"), tid("thread:unrelated")];
    const [p, pAlias] = [tid("thread:delegated-task:p%3A1"), tid("thread:delegated-task:p:1")];
    const gpRun = yield* mk(gp, "Grandparent Secret", "GP_SECRET");
    yield* mk(unrel, "Unrelated Thread", "UNRELATED_VISIBLE");
    const pRun1 = yield* fk(gp, p, gpRun.id, "Parent Secret", "PARENT_SECRET");
    yield* fk(p, fsib, pRun1.id, "Forked Sibling", "FORKED_SIBLING_OWN");
    const pRun2 = yield* turn(p, "p2", "Parent active", false);
    const pRef = { parentThreadId: p, parentRunId: pRun2.id, parentNodeId: pRun2.rootNodeId! };
    const spawn = (k: string, role: "review" | "implementation", task: string) => {
      const commandId = cid(`d:${k}`);
      const req = { commandId, task, role, ...pRef, ...db };
      return d({ type: "delegated_task.request", ...req }).pipe(
        Effect.as(IdAllocator.derive.delegatedTaskThread({ commandId })),
      );
    };
    const rev = yield* spawn("rev", "review", "Rev");
    const sib = yield* spawn("sib", "review", "SIBLING_PRIOR");
    const imp = yield* spawn("imp", "implementation", "Imp");
    yield* Effect.all([done(sib), done(p)]);
    const [rScope, iScope] = [scopeOf(rev), scopeOf(imp)];
    const withRev = Effect.provideService(McpInvocationContext.McpInvocationContext, rScope);
    const r = (id: C.ThreadId, o: Partial<C.OrchestratorMcpThreadReadInput> = {}, s = rScope) =>
      mcp.readThread(s, { threadId: id, ...o });
    const w = (id: C.ThreadId, s = rScope) => mcp.waitForThread(s, { threadId: id, timeoutMs: 1 });
    const deny = <A, R>(e: Effect.Effect<A, C.OrchestratorMcpFailure, R>) =>
      Effect.flip(e).pipe(Effect.map((x) => expect(x.code).toBe("capability_denied")));
    const denyAll = (id: C.ThreadId) =>
      Effect.all([deny(r(id)), deny(w(id)), deny(readThreadAccess(id).pipe(withRev))]);
    const allow = (s: McpInvocationContext.McpInvocationScope, id: C.ThreadId) =>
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
    const setParent = (id: C.ThreadId, parent: C.ThreadId | null) =>
      sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.lineage.parentThreadId', ${parent}) WHERE thread_id = ${id}`;
    expect((yield* store.getThreadShell(rev))?.lineage.delegatedRole).toBe("review");
    expect((yield* store.getThread(rev)).lineage.delegatedRole).toBe("review");
    for (const t of [p, gp]) yield* denyAll(t);
    yield* Effect.all([deny(r(pAlias)), deny(readThreadAccess(pAlias).pipe(withRev))]);
    let body = "";
    for (let cur: number | null = -1; cur !== null;) {
      const pg: C.OrchestratorMcpThreadReadResult = yield* r(fsib, {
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
    const l = yield* mcp.listThreads(rScope, { projectId });
    expect([l.threads.some((t) => t.threadId === p || t.threadId === gp), l.total]).toEqual([
      false,
      l.threads.length,
    ]);
    for (const q of ["Secret", "PARENT_SECRET", "GP_SECRET"]) expect(yield* search(q)).toEqual([]);
    expect((yield* search("UNRELATED_VISIBLE")).map((x) => x.threadId)).toContain(unrel);
    yield* Effect.all([allow(rScope, sib), allow(rScope, unrel), allow(iScope, p)]);
    expect((yield* store.getLineageAncestors(rev, 1)).status).toBe("over_depth");
    yield* setParent(p, null);
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* denyAll(unrel);
    yield* Effect.all([setParent(p, gp), setParent(gp, p)]);
    expect((yield* store.getLineageAncestors(rev)).status).toBe("cyclic");
    yield* denyAll(unrel);
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${p}`;
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* denyAll(unrel);
    expect(yield* search("Unrelated")).toEqual([]);
    const selfIds = (yield* mcp.listThreads(rScope, { projectId })).threads.map((t) => t.threadId);
    expect([selfIds, (yield* r(rev)).thread.threadId]).toEqual([[rev], rev]);
  }).pipe(Effect.provide(layer)),
);
