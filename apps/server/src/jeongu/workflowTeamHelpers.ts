import type { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RunContext } from "../workflows/workflow.ts";
import * as WorkflowAgents from "../workflows/WorkflowAgents.ts";
import type * as WorkflowAgent from "../workflows/workflowAgent.ts";
import { DELIVERY_OFF } from "./workflowDeliveryReason.ts";
import type { ReviewCoverage } from "./workflowReview.ts";

const READ_ONLY: WorkflowRolePolicy = {
  readOnly: true,
  allowDelegation: false,
  allowWorkflowControl: false,
};
const BLIND_CRITIC_READ_ONLY: WorkflowRolePolicy = {
  ...READ_ONLY,
  disableAutoMemory: true,
};
const CONT_KEYS = new Set("brief returns issue timeout maxPause quiet retryDeadTurn".split(" "));
export const CoordinatorRouteSchema = Schema.Struct({
  action: Schema.Literals(["delegate", "revise", "ask_human", "noop"]),
  targetBot: Schema.optional(Schema.String),
  brief: Schema.String,
  reason: Schema.String,
});
export const CriticVerdictSchema = Schema.Struct({
  verdict: Schema.Literals(["pass", "warn", "fail"]),
  summary: Schema.String,
});
export interface WarmMakerThreadHandle extends WorkflowAgent.AgentThread {
  readonly runId: string;
}
export class WorkflowTeamError extends Schema.TaggedError<WorkflowTeamError>()(
  "WorkflowTeamError",
  { code: Schema.String, subject: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.code === DELIVERY_OFF
      ? this.subject
      : `Workflow team helper failed (${this.code}): ${this.subject}`;
  }
}
const teamError = (code: string, subject: string) => new WorkflowTeamError({ code, subject });

const requireEffort = (model: WorkflowAgents.AgentModel | undefined, role: string) => {
  if (!model?.instanceId.trim() || !model.model.trim())
    return Effect.fail(teamError("MISSING_EFFORT", role));
  const fam = WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model);
  const keys: ReadonlyArray<string> = fam
    ? [WorkflowAgents.EFFORT_KEY[fam]]
    : Object.values(WorkflowAgents.EFFORT_KEY);
  return model.options?.some(
    (o) => keys.includes(o.id) && typeof o.value === "string" && o.value.trim() !== "",
  )
    ? Effect.succeed(model)
    : Effect.fail(teamError("MISSING_EFFORT", `${role}:${model.model}`));
};

const assertOwnedMakerThread = Effect.fn("team.assertOwnedMakerThread")(function* (
  t: WorkflowAgent.AgentThread,
) {
  const run = yield* RunContext;
  const [steps, audits] = yield* Effect.all([run.store.steps(run.runId), run.listStepAudits]);
  const owned = steps.some(
    (s) =>
      s.kind === "agent" &&
      s.status === "completed" &&
      s.thread_id === t.threadId &&
      (s.environment_id ?? undefined) === t.environment &&
      audits.some((a) => a.stepName === s.name && a.role === "maker" && !a.threadInherited),
  );
  return owned ? run.runId : yield* teamError("RUN_MISMATCH", t.threadId);
});

export function buildCoordinatorLaunch(input: {
  project: string;
  brief: string;
  preset?: "default" | "fast-gemini";
}) {
  const fast = input.preset === "fast-gemini";
  const providerInstanceId = fast ? ("antigravity" as const) : ("claudeAgent" as const);
  return {
    providerInstanceId,
    enforcementBadge: fast ? ("detect_and_stop" as const) : ("host_enforced" as const),
    enforcementCopy: fast
      ? "Detect-and-stop (after the fact): a write can land before the cancel takes effect"
      : "Host-enforced read-only",
    agentOptions: {
      project: input.project,
      brief: input.brief,
      model: {
        instanceId: providerInstanceId,
        model: fast ? "gemini-4-neon" : "claude-sonnet-5-5",
        options: [{ id: fast ? "thought_level" : "effort", value: "medium" }],
      } satisfies WorkflowAgents.AgentModel,
      rolePolicy: READ_ONLY,
      returns: CoordinatorRouteSchema,
    },
  };
}

const ref = (t: WorkflowAgent.AgentThread): WorkflowAgent.AgentThread =>
  t.environment === undefined
    ? { threadId: t.threadId }
    : { threadId: t.threadId, environment: t.environment };

export const bindWarmMakerThread = Effect.fn("team.bindWarmMakerThread")(function* (
  t: WorkflowAgent.AgentThread,
): Effect.fn.Return<WarmMakerThreadHandle, WorkflowTeamError, RunContext> {
  return { runId: yield* assertOwnedMakerThread(t), ...ref(t) };
});

export type WarmMakerStepInput<A = string, I = string> =
  | (Omit<WorkflowAgent.AgentOptions<A, I>, "thread"> & { thread?: undefined; stagingDir?: string })
  | (Pick<
      WorkflowAgent.AgentOptions<A, I>,
      "brief" | "returns" | "issue" | "timeout" | "maxPause" | "quiet" | "retryDeadTurn"
    > & { thread: WarmMakerThreadHandle; rolePolicy?: WorkflowRolePolicy });

export const buildWarmMakerStep = Effect.fn("team.warmMaker")(function* <A = string, I = string>(
  input: WarmMakerStepInput<A, I>,
): Effect.fn.Return<WorkflowAgent.AgentOptions<A, I>, WorkflowTeamError, RunContext> {
  if (input.thread !== undefined) {
    const { runId } = yield* RunContext;
    const t = input.thread;
    if (t.runId !== runId) return yield* teamError("RUN_MISMATCH", t.runId);
    yield* assertOwnedMakerThread(t);
    if (input.rolePolicy !== undefined) return yield* teamError("IMMUTABLE_ROLE", t.threadId);
    const out: Record<string, unknown> = { thread: ref(t) };
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || k === "thread") continue;
      if (!CONT_KEYS.has(k)) return yield* teamError("IMMUTABLE_THREAD_OPTION", k);
      out[k] = v;
    }
    return out as unknown as WorkflowAgent.AgentOptions<A, I>;
  }
  const { stagingDir, rolePolicy, thread: _unused, ...rest } = input;
  const model = yield* requireEffort(rest.model, "maker");
  if (rolePolicy?.allowWorkflowControl === true)
    return yield* teamError("UNSAFE_POLICY", "allowWorkflowControl");
  const isClaude =
    WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model) === "claude";
  const dir = stagingDir?.trim();
  if (isClaude) {
    if (dir && rolePolicy?.writeRoots !== undefined)
      return yield* teamError("UNSAFE_POLICY", "writeRoots");
    const roots = rolePolicy?.writeRoots ?? (dir ? [dir] : undefined);
    if (!roots?.length) return yield* teamError("UNSAFE_PATH", "stagingDir");
    const disallowedTools = [
      ...new Set(["Bash", "PowerShell", ...(rolePolicy?.disallowedTools ?? [])]),
    ];
    return {
      ...rest,
      rolePolicy: {
        ...rolePolicy,
        writeRoots: roots,
        disallowedTools,
        allowWorkflowControl: false,
      },
    };
  }
  return { ...rest, rolePolicy: { ...rolePolicy, allowWorkflowControl: false } };
});

type Verdict = typeof CriticVerdictSchema.Type;
export const runGatedCritic = Effect.fn("team.gatedCritic")(function* <
  R = undefined,
  E = never,
  C = never,
>(input: {
  readonly checks: ReadonlyArray<{
    readonly stepName: string;
    readonly label?: string;
    readonly blocking?: boolean;
    readonly result?: WorkflowAgent.CheckResult;
  }>;
  readonly makerFamily: string;
  readonly critic: Readonly<{
    project: string;
    brief: string;
    model: WorkflowAgents.AgentModel;
    coverage?: ReviewCoverage;
  }>;
  readonly invoke?: (
    launch: WorkflowAgent.AgentOptions<Verdict, Verdict>,
  ) => Effect.Effect<R, E, C>;
}) {
  const blocking = input.checks.filter((c) => c.blocking !== false);
  if (blocking.length === 0) return yield* teamError("MISSING_CHECK", "critic");
  const run = yield* RunContext;
  const [steps, audits] = yield* Effect.all([run.store.steps(run.runId), run.listStepAudits]);
  const failedChecks: Array<string> = [];
  for (const c of blocking) {
    const a = audits.find((x) => x.stepName === c.stepName && x.role === "cli");
    const ok = steps.some((s) => s.name === c.stepName && s.status === "completed");
    if (!ok || !a || a.exitCode === null) return yield* teamError("MISSING_CHECK", c.stepName);
    if (a.exitCode !== 0) failedChecks.push(c.label ?? c.stepName);
  }
  if (failedChecks.length > 0) return { skipped: true as const, failedChecks };
  yield* requireEffort(input.critic.model, "critic");
  yield* WorkflowAgents.assertDifferentFamily(input.makerFamily, input.critic.model).pipe(
    Effect.mapError(() => teamError("CRITIC_FAMILY", input.critic.model.model)),
  );
  const launch = {
    ...input.critic,
    rolePolicy: BLIND_CRITIC_READ_ONLY,
    excludeFamily: WorkflowAgents.modelFamilyOf(input.makerFamily, null, input.makerFamily)!,
    returns: CriticVerdictSchema,
  };
  return {
    skipped: false as const,
    failedChecks: [] as readonly string[],
    launch,
    result: input.invoke ? yield* input.invoke(launch) : undefined,
  };
});
