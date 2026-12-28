import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorkflowEnforcementTier } from "@t3tools/contracts/workflow";
import { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isPathWithinRoot, resolvePath } from "./claudeSafetyFloor.mjs";
import { boundLogId } from "./workflowLogFields.ts";

export { WorkflowRolePolicy };
export class WorkflowRolePolicyError extends Schema.TaggedError<WorkflowRolePolicyError>()(
  "WorkflowRolePolicyError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.reason;
  }
}

type Row = { readonly policy_json: string };
const READ_POLICY_ERROR = "Could not read workflow role policy.";
const SAVE_POLICY_ERROR = "Could not save workflow role policy.";
const PolicyJson = Schema.fromJsonString(WorkflowRolePolicy);
/**
 * What old bot team setup chats keep in their row beside a read-only policy: whether a person let
 * the chat run where nothing fully enforces read-only. Nothing writes it any more.
 */
const decodeSetupChat = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      setupConsultation: Schema.optional(Schema.Struct({ allowAdvisoryReadOnly: Schema.Boolean })),
    }),
  ),
);
const decodePolicy = Schema.decodeUnknownEffect(WorkflowRolePolicy);
const encodeJson = Schema.encodeEffect(PolicyJson);
const decodeJson = Schema.decodeUnknownEffect(PolicyJson);
const deny = (m: string) => new OrchestratorMcpFailure({ code: "capability_denied", message: m });
const mapMcpPolicyError =
  (operation: string, threadId: ThreadId, message: string) =>
  <A, R>(effect: Effect.Effect<A, WorkflowRolePolicyError, R>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(message, {
          operation,
          threadId: boundLogId(threadId),
          errorTag: cause._tag,
        }),
      ),
      Effect.mapError(() => new OrchestratorMcpFailure({ code: "orchestration_error", message })),
    );
const uniq = (xs: ReadonlyArray<string>) => [...new Set(xs)].toSorted();

export const requiresClaudeRolePolicyEnforcement = (p: WorkflowRolePolicy): boolean =>
  p.writeRoots !== undefined || (p.disallowedTools?.length ?? 0) > 0;

// Codex's read-only strength follows each PC's Codex sandbox setting, so one PC's probe cannot flip this.
export const CODEX_READ_ONLY_VERIFIED = false;

export const computeRolePolicyEnforcementTier = (input: {
  readonly driver?: string | null | undefined;
  readonly rolePolicy?: WorkflowRolePolicy | null | undefined;
  readonly isLinkedEnvironment?: boolean | undefined;
  readonly codexReadOnlyVerified?: boolean | undefined;
}): WorkflowEnforcementTier => {
  const { driver } = input;
  const rolePolicy = input.rolePolicy ?? undefined;
  const readOnly = rolePolicy?.readOnly === true;
  if (input.isLinkedEnvironment && rolePolicy !== undefined) return "unsupported";
  if (driver === "claudeAgent") {
    // A shell could write past the write roots, so they hold only with both shells closed.
    const shellClosed = ["Bash", "PowerShell"].every((tool) =>
      rolePolicy?.disallowedTools?.includes(tool),
    );
    const writeRoots = rolePolicy?.writeRoots ?? [];
    return readOnly || (writeRoots.length > 0 && shellClosed) ? "host_enforced" : "advisory";
  }
  if (driver === "codex" && readOnly)
    return (input.codexReadOnlyVerified ?? CODEX_READ_ONLY_VERIFIED) ? "host_enforced" : "advisory";
  // It is stopped after the fact, so a write can land first.
  return driver === "antigravity" && readOnly ? "detect_and_stop" : "advisory";
};

const norm = (p: WorkflowRolePolicy, baseDir?: string): WorkflowRolePolicy => {
  const d = uniq((p.disallowedTools ?? []).map((t) => t.trim()).filter(Boolean));
  const w = p.writeRoots?.map((r) => resolvePath(r.trim(), "", baseDir) || ".");
  return {
    ...(p.readOnly ? { readOnly: true } : {}),
    ...(w ? { writeRoots: uniq(w) } : {}),
    ...(d.length ? { disallowedTools: d } : {}),
    ...(p.allowDelegation === false ? { allowDelegation: false } : {}),
    ...(p.allowWorkflowControl === false ? { allowWorkflowControl: false } : {}),
    ...(p.disableAutoMemory ? { disableAutoMemory: true } : {}),
  };
};
const validate = (input: unknown, baseDir?: string) =>
  decodePolicy(input).pipe(
    Effect.mapError(
      (cause) => new WorkflowRolePolicyError({ reason: "Invalid workflow role policy.", cause }),
    ),
    Effect.flatMap((p) =>
      p.writeRoots?.some((r) => !r.trim()) || p.disallowedTools?.some((t) => !t.trim())
        ? Effect.fail(new WorkflowRolePolicyError({ reason: "Invalid rolePolicy: empty entry." }))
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
    disableAutoMemory: Boolean(p.disableAutoMemory || c.disableAutoMemory),
  });
};

const storeError = (reason: string) => (cause: unknown) =>
  new WorkflowRolePolicyError({ reason, cause });

const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read = (t: ThreadId) =>
    sql<Row>`SELECT policy_json FROM jeongu_workflow_role_policies WHERE thread_id = ${t}`;
  return {
    /** Whether `t` is an old setup chat that a person hasn't let run on `driver`. */
    needsAdvisoryConsent: Effect.fn("WorkflowRolePolicyStore.needsAdvisoryConsent")(
      function* (t: ThreadId, driver: string | undefined) {
        const rolePolicy = { readOnly: true };
        if (computeRolePolicyEnforcementTier({ driver, rolePolicy }) === "host_enforced")
          return false;
        const [row] = yield* NodeSqliteClient.readOnly(read(t));
        const saved = row && (yield* decodeSetupChat(row.policy_json)).setupConsultation;
        return saved?.allowAdvisoryReadOnly === false;
      },
      Effect.mapError(storeError(READ_POLICY_ERROR)),
    ),
    bindImmutable: Effect.fn("WorkflowRolePolicyStore.bindImmutable")(function* (
      t: ThreadId,
      raw: WorkflowRolePolicy,
      baseDir?: string,
    ) {
      const policy = yield* validate(raw, baseDir);
      const json = yield* encodeJson(policy).pipe(
        Effect.mapError(
          (cause) => new WorkflowRolePolicyError({ reason: SAVE_POLICY_ERROR, cause }),
        ),
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      const tx = Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES (${t}, ${json}, ${now})`;
        const [row] = yield* read(t);
        return row?.policy_json === json
          ? policy
          : yield* new WorkflowRolePolicyError({ reason: "Thread rolePolicy is immutable." });
      });
      return yield* sql.withTransaction(tx).pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new WorkflowRolePolicyError({ reason: SAVE_POLICY_ERROR, cause })),
        }),
      );
    }),
    get: Effect.fn("WorkflowRolePolicyStore.get")(function* (t: ThreadId) {
      const [row] = yield* read(t).pipe(
        NodeSqliteClient.readOnly,
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new WorkflowRolePolicyError({ reason: READ_POLICY_ERROR, cause })),
        }),
      );
      return row
        ? yield* decodeJson(row.policy_json).pipe(
            Effect.mapError(
              (cause) => new WorkflowRolePolicyError({ reason: READ_POLICY_ERROR, cause }),
            ),
            Effect.flatMap((policy) => validate(policy)),
          )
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
  const p =
    s && id
      ? yield* mapMcpPolicyError("assertRolePolicyAllowsMcp", id, READ_POLICY_ERROR)(s.get(id))
      : undefined;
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
  yield* mapMcpPolicyError(
    "inheritRolePolicyForChild",
    childId,
    SAVE_POLICY_ERROR,
  )(s.bindImmutable(childId, intersectRolePolicies(p)));
});
