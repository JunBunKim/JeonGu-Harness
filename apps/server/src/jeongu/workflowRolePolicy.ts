import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isPathWithinRoot, resolvePath } from "./claudeSafetyFloor.ts";

export { WorkflowRolePolicy };
export class WorkflowRolePolicyError extends Schema.TaggedError<WorkflowRolePolicyError>()(
  "WorkflowRolePolicyError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

type Row = { readonly policy_json: string };
type Msg = { readonly message: string };
const PolicyJson = Schema.fromJsonString(WorkflowRolePolicy);
const decodePolicy = Schema.decodeUnknownEffect(WorkflowRolePolicy);
const encodeJson = Schema.encodeEffect(PolicyJson);
const decodeJson = Schema.decodeUnknownEffect(PolicyJson);
const err = (c: Msg | string) =>
  new WorkflowRolePolicyError({ reason: typeof c === "string" ? c : c.message });
const deny = (m: string) => new OrchestratorMcpFailure({ code: "capability_denied", message: m });
const mcpErr = (e: Msg) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: e.message });
const uniq = (xs: ReadonlyArray<string>) => [...new Set(xs)].toSorted();

export const requiresClaudeRolePolicyEnforcement = (p: WorkflowRolePolicy): boolean =>
  p.writeRoots !== undefined || (p.disallowedTools?.length ?? 0) > 0;

const norm = (p: WorkflowRolePolicy, baseDir?: string): WorkflowRolePolicy => {
  const d = uniq((p.disallowedTools ?? []).map((t) => t.trim()).filter(Boolean));
  const w = p.writeRoots?.map((r) => resolvePath(r.trim(), "", baseDir) || ".");
  return {
    ...(p.readOnly ? { readOnly: true } : {}),
    ...(w ? { writeRoots: uniq(w) } : {}),
    ...(d.length ? { disallowedTools: d } : {}),
    ...(p.allowDelegation === false ? { allowDelegation: false } : {}),
    ...(p.allowWorkflowControl === false ? { allowWorkflowControl: false } : {}),
  };
};
const validate = (input: unknown, baseDir?: string) =>
  decodePolicy(input).pipe(
    Effect.mapError(err),
    Effect.flatMap((p) =>
      p.writeRoots?.some((r) => !r.trim()) || p.disallowedTools?.some((t) => !t.trim())
        ? Effect.fail(err("Invalid rolePolicy: empty entry."))
        : Effect.succeed(norm(p, baseDir)),
    ),
  );

export const intersectRolePolicies = (parent: WorkflowRolePolicy, child?: WorkflowRolePolicy) => {
  const [p, c] = [norm(parent), child ? norm(child) : {}];
  const sub = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
    a.filter((x) => b.some((y) => isPathWithinRoot(x, y)));
  const [pw, cw] = [p.writeRoots, c.writeRoots];
  const w = !pw ? cw : !cw ? pw : [...sub(cw, pw), ...sub(pw, cw)];
  return norm({
    readOnly: Boolean(p.readOnly || c.readOnly),
    ...(w ? { writeRoots: w } : {}),
    disallowedTools: [...(p.disallowedTools ?? []), ...(c.disallowedTools ?? [])],
    allowDelegation: p.allowDelegation !== false && c.allowDelegation !== false,
    allowWorkflowControl: p.allowWorkflowControl !== false && c.allowWorkflowControl !== false,
  });
};

const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read = (t: ThreadId) =>
    sql<Row>`SELECT policy_json FROM jeongu_workflow_role_policies WHERE thread_id = ${t}`;
  const failSql = (c: Msg) => Effect.fail(err(c));
  return {
    bindImmutable: Effect.fn("WorkflowRolePolicyStore.bindImmutable")(function* (
      t: ThreadId,
      raw: WorkflowRolePolicy,
      baseDir?: string,
    ) {
      const policy = yield* validate(raw, baseDir);
      const json = yield* encodeJson(policy).pipe(Effect.mapError(err));
      const now = DateTime.formatIso(yield* DateTime.now);
      const tx = Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES (${t}, ${json}, ${now})`;
        const [row] = yield* read(t);
        return row?.policy_json === json ? policy : yield* err(`Thread ${t} rolePolicy immutable.`);
      });
      return yield* sql.withTransaction(tx).pipe(Effect.catchTags({ SqlError: failSql }));
    }),
    get: Effect.fn("WorkflowRolePolicyStore.get")(function* (t: ThreadId) {
      const [row] = yield* read(t).pipe(Effect.catchTags({ SqlError: failSql }));
      return row
        ? yield* decodeJson(row.policy_json).pipe(Effect.mapError(err), Effect.flatMap(validate))
        : undefined;
    }),
  };
});

type Store = Effect.Success<typeof makeStore>;
export class WorkflowRolePolicyStore extends Context.Service<WorkflowRolePolicyStore, Store>()(
  "t3/jeongu/workflowRolePolicy/WorkflowRolePolicyStore",
) {
  static readonly layer = Layer.effect(WorkflowRolePolicyStore, makeStore);
}

const optStore = Effect.map(Effect.serviceOption(WorkflowRolePolicyStore), Option.getOrUndefined);
export type RolePolicyMcpGate = "write" | "delegate" | "control" | "start" | "remoteStart";
export const assertRolePolicyAllowsMcp = Effect.fn("WorkflowRolePolicy.assertMcp")(function* (
  id: ThreadId | undefined,
  gate: RolePolicyMcpGate,
  store?: Store,
) {
  const s = id ? (store ?? (yield* optStore)) : undefined;
  const p = s && id ? yield* s.get(id).pipe(Effect.mapError(mcpErr)) : undefined;
  if (!p) return undefined;
  if (p.readOnly) return yield* deny("Thread rolePolicy is readOnly.");
  if (p.allowDelegation === false && (gate === "delegate" || gate === "start"))
    return yield* deny("rolePolicy: allowDelegation is false.");
  if (p.allowWorkflowControl === false && gate === "control")
    return yield* deny("rolePolicy: allowWorkflowControl is false.");
  return gate === "remoteStart" ? yield* deny("rolePolicy: unlinked or remote launch refused.") : p;
});
export const inheritRolePolicyForChild = Effect.fn("WorkflowRolePolicy.inheritForChild")(function* (
  parentId: ThreadId | undefined,
  childId: ThreadId,
  store?: Store,
) {
  const s = store ?? (yield* optStore);
  const p = yield* assertRolePolicyAllowsMcp(parentId, "start", s);
  if (!p || !s) return;
  yield* s.bindImmutable(childId, intersectRolePolicies(p)).pipe(Effect.mapError(mcpErr));
});
