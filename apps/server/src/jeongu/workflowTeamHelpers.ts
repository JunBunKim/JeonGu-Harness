import type { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RunContext } from "../workflows/workflow.ts";
import * as WorkflowAgents from "../workflows/WorkflowAgents.ts";
import type * as WorkflowAgent from "../workflows/workflowAgent.ts";

const READ_ONLY: WorkflowRolePolicy = {
  readOnly: true,
  allowDelegation: false,
  allowWorkflowControl: false,
};
const EFFORT_KEY = { claude: "effort", codex: "reasoningEffort", gemini: "thought_level" } as const;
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
  {
    code: Schema.String,
    subject: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Workflow team helper failed (${this.code}): ${this.subject}`;
  }
}

const teamError = (code: string, subject: string) => new WorkflowTeamError({ code, subject });

const requireEffort = (model: WorkflowAgents.AgentModel | undefined, role: string) => {
  if (!model?.instanceId.trim() || !model.model.trim())
    return Effect.fail(teamError("MISSING_EFFORT", role));
  const fam = WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model);
  const keys: ReadonlyArray<string> = fam ? [EFFORT_KEY[fam]] : Object.values(EFFORT_KEY);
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
  const m = steps.filter(
    (s) =>
      s.kind === "agent" &&
      s.status === "completed" &&
      s.thread_id === t.threadId &&
      (s.environment_id ?? undefined) === t.environment,
  );
  const bad =
    audits.length > 0 &&
    m.every((s) => audits.some((a) => a.stepName === s.name && a.role !== "maker"));
  if (m.length === 0 || bad) return yield* teamError("RUN_MISMATCH", t.threadId);
  return run.runId;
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

export const bindWarmMakerThread = Effect.fn("team.bindWarmMakerThread")(function* (
  t: WorkflowAgent.AgentThread,
): Effect.fn.Return<WarmMakerThreadHandle, WorkflowTeamError, RunContext> {
  const runId = yield* assertOwnedMakerThread(t);
  return t.environment === undefined
    ? { runId, threadId: t.threadId }
    : { runId, threadId: t.threadId, environment: t.environment };
});

export type WarmMakerStepInput<A = string, I = string> =
  | (Omit<WorkflowAgent.AgentOptions<A, I>, "thread"> & { thread?: undefined; stagingDir?: string })
  | (Pick<
      WorkflowAgent.AgentOptions<A, I>,
      "brief" | "returns" | "issue" | "timeout" | "maxPause" | "quiet" | "retryDeadTurn"
    > & {
      thread: WarmMakerThreadHandle;
      rolePolicy?: WorkflowRolePolicy;
    });

export const buildWarmMakerStep = Effect.fn("team.warmMaker")(function* <A = string, I = string>(
  input: WarmMakerStepInput<A, I>,
): Effect.fn.Return<WorkflowAgent.AgentOptions<A, I>, WorkflowTeamError, RunContext> {
  if (input.thread !== undefined) {
    const { runId } = yield* RunContext;
    const t = input.thread;
    if (t.runId !== runId) return yield* teamError("RUN_MISMATCH", t.runId);
    yield* assertOwnedMakerThread(t);
    if (input.rolePolicy !== undefined) return yield* teamError("IMMUTABLE_ROLE", t.threadId);
    const out: Record<string, unknown> = {
      thread:
        t.environment === undefined
          ? { threadId: t.threadId }
          : { threadId: t.threadId, environment: t.environment },
    };
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || k === "thread") continue;
      if (!CONT_KEYS.has(k)) return yield* teamError("IMMUTABLE_THREAD_OPTION", k);
      out[k] = v;
    }
    return out as unknown as WorkflowAgent.AgentOptions<A, I>;
  }
  const { stagingDir, rolePolicy, thread: _unused, ...rest } = input;
  const model = yield* requireEffort(rest.model, "maker");
  const isClaude =
    WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model) === "claude";
  const dir = stagingDir?.trim();
  if (!rolePolicy && isClaude && !dir) return yield* teamError("UNSAFE_PATH", "stagingDir");
  const def: WorkflowRolePolicy = isClaude
    ? { writeRoots: [dir!], disallowedTools: ["Bash", "PowerShell"], allowWorkflowControl: false }
    : { allowWorkflowControl: false };
  return { ...rest, rolePolicy: rolePolicy ?? def };
});

type Verdict = typeof CriticVerdictSchema.Type;
export const runGatedCritic = Effect.fn("team.gatedCritic")(function* <
  R = undefined,
  E = never,
  C = never,
>(input: {
  readonly checks: ReadonlyArray<{
    label: string;
    result: WorkflowAgent.CheckResult;
    blocking?: boolean;
  }>;
  readonly makerFamily: string;
  readonly critic: Readonly<{ project: string; brief: string; model: WorkflowAgents.AgentModel }>;
  readonly invoke?: (
    launch: WorkflowAgent.AgentOptions<Verdict, Verdict>,
  ) => Effect.Effect<R, E, C>;
}) {
  const blocking = input.checks.filter((c) => c.blocking !== false);
  if (blocking.length === 0) return yield* teamError("MISSING_CHECK", "critic");
  const failedChecks = blocking.filter((c) => !c.result.passed).map((c) => c.label);
  if (failedChecks.length > 0) return { skipped: true as const, failedChecks };
  yield* requireEffort(input.critic.model, "critic");
  yield* WorkflowAgents.assertDifferentFamily(input.makerFamily, input.critic.model).pipe(
    Effect.mapError(() => teamError("CRITIC_FAMILY", input.critic.model.model)),
  );
  const excludeFamily = WorkflowAgents.modelFamilyOf(input.makerFamily, null, input.makerFamily)!;
  const launch = {
    ...input.critic,
    rolePolicy: READ_ONLY,
    excludeFamily,
    returns: CriticVerdictSchema,
  };
  return {
    skipped: false as const,
    failedChecks: [] as readonly string[],
    launch,
    result: input.invoke ? yield* input.invoke(launch) : undefined,
  };
});
