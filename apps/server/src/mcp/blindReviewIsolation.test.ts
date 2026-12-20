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
const projectId = C.ProjectId.make("project:br");
const instanceId = C.ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" } as const;
const modes = { runtimeMode: "full-access", interactionMode: "default", modelSelection } as const;
const byUser = { createdBy: "user", creationSource: "web" } as const;
const cBase = { projectId, ...modes, ...byUser, branch: null, worktreePath: null } as const;
const mBase = { ...byUser, modelSelection, attachments: [] } as const;
const dBase = { ...modes, createdBy: "agent", creationSource: "mcp" } as const;
const cid = C.CommandId.make;
const tid = C.ThreadId.make;
const scopeOf = (threadId: C.ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: C.EnvironmentId.make("env:br"),
  requestNamespace: `t:${threadId}`,
  thread: { threadId, providerInstanceId: instanceId, providerSessionId: `s:${threadId}` },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});
const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
  instanceId,
  driver: C.ProviderDriverKind.make("codex"),
  model: "gpt-5.4",
  cwd: "/w",
  capabilities: CodexProviderCapabilities,
  turns: [],
});
const base = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "br",
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
});
const layer = Layer.mergeAll(
  OrchestratorMcpService.layer,
  McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer),
).pipe(Layer.provideMerge(base));

it.effect("persists delegatedRole, isolates blind review subagents, and fails closed", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const toolkit = yield* ThreadToolkit;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'BR', '/w', '[]', ${ISO}, ${ISO})`;
    const runOf = (id: C.ThreadId) =>
      store.getThreadProjection(id).pipe(Effect.map((x) => x.runs.at(-1)!));
    const done = (id: C.ThreadId) =>
      sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${ISO}, payload_json = json_set(payload_json, '$.status', 'completed', '$.completedAt', ${ISO}) WHERE thread_id = ${id}`.pipe(
        Effect.andThen(runOf(id)),
      );
    const turn = (threadId: C.ThreadId, k: string, text: string, fin = true) => {
      const a = {
        commandId: cid(`m:${k}`),
        threadId,
        messageId: C.MessageId.make(k),
        text,
        ...mBase,
      };
      return orch
        .dispatch({ type: "message.dispatch", dispatchMode: { type: "start_immediately" }, ...a })
        .pipe(Effect.andThen(fin ? done(threadId) : runOf(threadId)));
    };
    const mk = (id: C.ThreadId, title: string, text: string) =>
      orch
        .dispatch({ type: "thread.create", commandId: cid(id), threadId: id, title, ...cBase })
        .pipe(Effect.andThen(turn(id, id, text)));
    const fk = (src: C.ThreadId, dst: C.ThreadId, runId: C.RunId, title: string, text: string) => {
      const f = { commandId: cid(dst), sourceThreadId: src, targetThreadId: dst, title, ...byUser };
      return orch
        .dispatch({ type: "thread.fork", sourcePoint: { type: "run", runId }, ...f })
        .pipe(Effect.andThen(turn(dst, dst, text)));
    };
    const gp = tid("thread:gp");
    const p = tid("thread:delegated-task:parent%3A1");
    const pAlias = tid("thread:delegated-task:parent:1");
    const fsib = tid("thread:forked-sibling");
    const unrel = tid("thread:unrelated");
    const gpRun = yield* mk(gp, "Grandparent Secret", "GP_SECRET_TOKEN");
    yield* mk(unrel, "Unrelated Thread", "UNRELATED_VISIBLE");
    const pRun1 = yield* fk(gp, p, gpRun.id, "Parent Secret", "PARENT_SECRET_TOKEN");
    yield* fk(p, fsib, pRun1.id, "Forked Sibling", "FORKED_SIBLING_OWN");
    const pRun2 = yield* turn(p, "p2", "Parent active", false);
    const pRef = { parentThreadId: p, parentRunId: pRun2.id, parentNodeId: pRun2.rootNodeId! };
    const spawn = (k: string, role: "review" | "implementation", task: string) => {
      const commandId = cid(`d:${k}`);
      return orch
        .dispatch({ type: "delegated_task.request", commandId, task, role, ...pRef, ...dBase })
        .pipe(Effect.as(IdAllocator.derive.delegatedTaskThread({ commandId })));
    };
    const rev = yield* spawn("rev", "review", "Rev");
    const sib = yield* spawn("sib", "review", "SIBLING_PRIOR");
    const imp = yield* spawn("imp", "implementation", "Imp");
    yield* done(sib);
    yield* done(p);
    const [rScope, iScope] = [scopeOf(rev), scopeOf(imp)];
    const withRev = Effect.provideService(McpInvocationContext.McpInvocationContext, rScope);
    const r = (id: C.ThreadId, o = {}, s = rScope) => mcp.readThread(s, { threadId: id, ...o });
    const w = (id: C.ThreadId, s = rScope) => mcp.waitForThread(s, { threadId: id, timeoutMs: 1 });
    const deny = <A, R>(eff: Effect.Effect<A, C.OrchestratorMcpFailure, R>) =>
      eff.pipe(
        Effect.flip,
        Effect.map((e) => expect(e.code).toBe("capability_denied")),
      );
    const search = (query: string) =>
      toolkit.handle("t3_thread_search", { query }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((xs) => {
          const res = xs.at(-1)!.result;
          return "matches" in res ? res.matches : [];
        }),
        withRev,
      );
    expect((yield* store.getThreadShell(rev))?.lineage.delegatedRole).toBe("review");
    expect((yield* store.getThread(rev)).lineage.delegatedRole).toBe("review");
    for (const t of [p, gp, pAlias]) {
      yield* deny(r(t));
      yield* deny(readThreadAccess(t).pipe(withRev));
      if (t !== pAlias) yield* deny(w(t));
    }
    const p1 = yield* r(fsib, { afterPosition: -1, limit: 2 });
    expect([p1.items, p1.hasMore, p1.nextPosition !== null]).toEqual([[], true, true]);
    const texts: Array<string> = [];
    for (let cur = p1.nextPosition, more = p1.hasMore; more && cur !== null;) {
      const pg = yield* r(fsib, { afterPosition: cur, limit: 2 });
      texts.push(...pg.items.map((x) => x.text ?? ""));
      [cur, more] = [pg.nextPosition, pg.hasMore];
    }
    expect(texts.join("\n")).toContain("FORKED_SIBLING_OWN");
    expect(texts.join("\n")).not.toMatch(/PARENT_SECRET_TOKEN|GP_SECRET_TOKEN/);
    const listed = yield* mcp.listThreads(rScope, { projectId });
    expect(listed.threads.some((t) => t.threadId === p || t.threadId === gp)).toBe(false);
    expect(listed.total).toBe(listed.threads.length);
    for (const q of ["Secret", "PARENT_SECRET_TOKEN", "GP_SECRET_TOKEN"])
      expect(yield* search(q)).toEqual([]);
    expect((yield* search("UNRELATED_VISIBLE")).map((m) => m.threadId)).toContain(unrel);
    for (const ok of [sib, unrel]) {
      expect((yield* r(ok)).items.length).toBeGreaterThan(0);
      expect((yield* w(ok)).threadId).toBe(ok);
    }
    expect((yield* r(p, {}, iScope)).items.length).toBeGreaterThan(0);
    expect((yield* w(p, iScope)).threadId).toBe(p);
    expect((yield* store.getLineageAncestors(rev, 1)).status).toBe("over_depth");
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.lineage.parentThreadId', ${p}) WHERE thread_id = ${gp}`;
    expect((yield* store.getLineageAncestors(rev)).status).toBe("cyclic");
    yield* deny(r(unrel));
    yield* deny(w(unrel));
    yield* deny(readThreadAccess(unrel).pipe(withRev));
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${p}`;
    expect((yield* store.getLineageAncestors(rev)).status).toBe("incomplete");
    yield* deny(r(unrel));
    expect(yield* search("Unrelated")).toEqual([]);
    expect((yield* mcp.listThreads(rScope, { projectId })).threads.map((t) => t.threadId)).toEqual([
      rev,
    ]);
    expect((yield* r(rev)).thread.threadId).toBe(rev);
  }).pipe(Effect.provide(layer)),
);
