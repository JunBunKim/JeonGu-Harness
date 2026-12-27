import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorkflowEnforcementStatus } from "@t3tools/contracts/workflow";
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
import { boundLogId } from "./workflowRoomLog.ts";

export { WorkflowRolePolicy };
export class WorkflowRolePolicyError extends Schema.TaggedError<WorkflowRolePolicyError>()(
  "WorkflowRolePolicyError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.reason;
  }
}

/**
 * Marks a thread as a chat about one project's bot team. Kept in the thread's role policy row, so
 * neither can exist without the other. A person may turn on `allowAdvisoryReadOnly` later.
 */
export const SetupConsultation = Schema.Struct({
  projectId: ProjectId,
  canonicalRoot: Schema.String,
  allowAdvisoryReadOnly: Schema.Boolean,
});
export type SetupConsultation = typeof SetupConsultation.Type;
export const SETUP_CONSULTATION_POLICY = { readOnly: true, allowWorkflowControl: false } as const;

type Row = { readonly policy_json: string };
const READ_POLICY_ERROR = "Could not read workflow role policy.";
const SAVE_POLICY_ERROR = "Could not save workflow role policy.";
const PolicyJson = Schema.fromJsonString(WorkflowRolePolicy);
const ConsultationJson = Schema.fromJsonString(
  Schema.Struct({ setupConsultation: Schema.optional(SetupConsultation) }),
);
const ConsultationRow = Schema.fromJsonString(
  Schema.Struct({ ...WorkflowRolePolicy.fields, setupConsultation: SetupConsultation }),
);
const encodeConsultationRow = Schema.encodeEffect(ConsultationRow);
const decodeConsultation = Schema.decodeUnknownEffect(ConsultationJson);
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
}): WorkflowEnforcementStatus => {
  const driver = input.driver ?? null;
  const rp = input.rolePolicy ?? undefined;
  const readOnly = rp?.readOnly === true;
  const writeRoots = [...(rp?.writeRoots ?? [])];
  const disallowedTools = [...(rp?.disallowedTools ?? [])];
  // assertRolePolicyAllowsMcp denies all MCP gates on readOnly, so report effective permissions.
  const base = {
    driver,
    readOnly,
    writeRoots,
    disallowedTools,
    allowDelegation: !readOnly && rp?.allowDelegation !== false,
    allowWorkflowControl: !readOnly && rp?.allowWorkflowControl !== false,
  };
  if (input.isLinkedEnvironment && rp !== undefined) {
    return {
      ...base,
      tier: "unsupported",
      label: "Unsupported / refused",
      detail: "Role policy is refused on linked or remote environments.",
    };
  }
  if (driver === "claudeAgent") {
    const shellClosed = disallowedTools.includes("Bash") && disallowedTools.includes("PowerShell");
    if (readOnly || (writeRoots.length > 0 && shellClosed)) {
      return {
        ...base,
        tier: "host_enforced",
        label: "Host-enforced",
        detail: readOnly
          ? "Claude host safety floor blocks writes and shell tools (Bash, PowerShell)."
          : "Claude host safety floor enforces writeRoots with Bash and PowerShell disallowed.",
      };
    }
    return {
      ...base,
      tier: "advisory",
      label: "Advisory",
      detail:
        writeRoots.length > 0
          ? "Shell tools are not fully disallowed (requires both Bash and PowerShell disallowed)."
          : "No host-enforced write containment is active.",
    };
  }
  if (driver === "codex" && readOnly) {
    return (input.codexReadOnlyVerified ?? CODEX_READ_ONLY_VERIFIED)
      ? {
          ...base,
          tier: "host_enforced",
          label: "Host-enforced",
          detail: "Codex read-only sandbox enforces read-only access.",
        }
      : {
          ...base,
          tier: "advisory",
          label: "Advisory",
          detail:
            "Codex read-only depends on this PC's Codex sandbox setting; treated as advisory.",
        };
  }
  if (driver === "antigravity" && readOnly) {
    return {
      ...base,
      tier: "detect_and_stop",
      label: "Detect-and-stop (after the fact)",
      detail: "Read-only uses detect-and-stop; a write can land before the cancel takes effect.",
    };
  }
  return {
    ...base,
    tier: "advisory",
    label: "Advisory",
    detail: "Provider write containment is advisory.",
  };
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
  const getConsultation = Effect.fn("WorkflowRolePolicyStore.getConsultation")(
    function* (t: ThreadId) {
      const [row] = yield* NodeSqliteClient.readOnly(read(t));
      return row && (yield* decodeConsultation(row.policy_json)).setupConsultation;
    },
    Effect.mapError(storeError(READ_POLICY_ERROR)),
  );
  return {
    getConsultation,
    /** Whether `t` is a setup consultation that a person hasn't let run on `driver`. */
    needsAdvisoryConsent: Effect.fn("WorkflowRolePolicyStore.needsAdvisoryConsent")(function* (
      t: ThreadId,
      driver: string | undefined,
    ) {
      const rolePolicy = SETUP_CONSULTATION_POLICY;
      const { tier } = computeRolePolicyEnforcementTier({ driver, rolePolicy });
      if (tier === "host_enforced") return false;
      return (yield* getConsultation(t))?.allowAdvisoryReadOnly === false;
    }),
    /** Binds the read-only policy and its consultation in one row. Call it before the first turn. */
    bindConsultation: Effect.fn("WorkflowRolePolicyStore.bindConsultation")(
      function* (t: ThreadId, setupConsultation: SetupConsultation) {
        const row = { ...SETUP_CONSULTATION_POLICY, setupConsultation };
        const json = yield* encodeConsultationRow(row);
        const now = DateTime.formatIso(yield* DateTime.now);
        // A plain insert: a thread that already has a policy can't become a consultation.
        yield* sql`INSERT INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES (${t}, ${json}, ${now})`;
      },
      Effect.mapError(storeError(SAVE_POLICY_ERROR)),
    ),
    /** Records a person's consent. Reports whether `t` is a consultation at all. */
    allowAdvisory: Effect.fn("WorkflowRolePolicyStore.allowAdvisory")(
      function* (t: ThreadId) {
        const changed = yield* sql`UPDATE jeongu_workflow_role_policies
        SET policy_json = json_set(policy_json, '$.setupConsultation.allowAdvisoryReadOnly', json('true'))
        WHERE thread_id = ${t} AND json_type(policy_json, '$.setupConsultation') = 'object'
        RETURNING thread_id`;
        return changed.length > 0;
      },
      Effect.mapError(storeError(SAVE_POLICY_ERROR)),
    ),
    /** A project's newest consultations whose threads still exist. */
    listConsultations: Effect.fn("WorkflowRolePolicyStore.listConsultations")(
      function* (projectId: ProjectId) {
        const rows = yield* NodeSqliteClient.readOnly(sql<{
          readonly thread_id: string;
          readonly created_at: string;
          readonly advisory: number;
        }>`SELECT p.thread_id, p.created_at,
          json_extract(p.policy_json, '$.setupConsultation.allowAdvisoryReadOnly') AS advisory
        FROM jeongu_workflow_role_policies AS p
        JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = p.thread_id AND t.deleted_at IS NULL
        WHERE json_extract(p.policy_json, '$.setupConsultation.projectId') = ${projectId}
        ORDER BY p.created_at DESC, p.thread_id DESC LIMIT 20`);
        return rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          projectId,
          createdAt: row.created_at,
          allowAdvisoryReadOnly: row.advisory === 1,
        }));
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
/** Read from the store, not from what the request says about itself. */
export const assertSetupConsultation = Effect.fn("WorkflowRolePolicy.assertSetupConsultation")(
  function* (threadId: ThreadId) {
    const store = yield* optStore;
    const consultation = store
      ? yield* mapMcpPolicyError(
          "assertSetupConsultation",
          threadId,
          READ_POLICY_ERROR,
        )(store.getConsultation(threadId))
      : undefined;
    if (!consultation) return yield* deny("Only a setup chat can propose a bot team.");
  },
);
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
