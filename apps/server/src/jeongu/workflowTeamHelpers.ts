import type { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RunContext } from "../workflows/workflow.ts";
import * as WorkflowAgents from "../workflows/WorkflowAgents.ts";
import type * as WorkflowAgent from "../workflows/workflowAgent.ts";

const DETECT_AND_STOP_COPY =
  "Detect-and-stop (after the fact): a write can land before the cancel takes effect";
const READ_ONLY: WorkflowRolePolicy = {
  readOnly: true,
  allowDelegation: false,
  allowWorkflowControl: false,
};
const EFFORT_KEY = { claude: "effort", codex: "reasoningEffort", gemini: "thought_level" } as const;
const FORBIDDEN_ON_CONTINUE = new Set(
  "project environment model title workspace runtimeMode interactionMode excludeFamily".split(" "),
);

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
export type CriticVerdict = typeof CriticVerdictSchema.Type;
export interface WarmMakerThreadHandle {
  readonly runId: string;
  readonly threadId: string;
  readonly environment?: string | undefined;
}

export class WorkflowTeamError extends Schema.TaggedError<WorkflowTeamError>()(
  "WorkflowTeamError",
  { code: Schema.String, subject: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Workflow team helper failed (${this.code}): ${this.subject}`;
  }
}

const teamError = (code: string, subject: string, cause?: unknown) =>
  new WorkflowTeamError({ code, subject, ...(cause === undefined ? {} : { cause }) });

const requireEffort = (model: WorkflowAgents.AgentModel | undefined, role: string) => {
  if (!model?.instanceId.trim() || !model.model.trim())
    return Effect.fail(teamError("MISSING_EFFORT", role));
  const fam = WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model);
  const keys: ReadonlyArray<string> = fam ? [EFFORT_KEY[fam]] : Object.values(EFFORT_KEY);
  const ok = model.options?.some(
    (o) => keys.includes(o.id) && typeof o.value === "string" && o.value.trim().length > 0,
  );
  return ok
    ? Effect.succeed(model)
    : Effect.fail(teamError("MISSING_EFFORT", `${role}:${model.model}`));
};

export function buildCoordinatorLaunch(input: {
  readonly project: string;
  readonly brief: string;
  readonly preset?: "default" | "fast-gemini";
}) {
  const fast = input.preset === "fast-gemini";
  const providerInstanceId = fast ? ("antigravity" as const) : ("claudeAgent" as const);
  const model: WorkflowAgents.AgentModel = {
    instanceId: providerInstanceId,
    model: fast ? "gemini-4-neon" : "claude-sonnet-5-5",
    options: [{ id: fast ? "thought_level" : "effort", value: "medium" }],
  };
  return {
    providerInstanceId,
    enforcementBadge: fast ? ("detect_and_stop" as const) : ("host_enforced" as const),
    enforcementCopy: fast ? DETECT_AND_STOP_COPY : "Host-enforced read-only",
    agentOptions: {
      project: input.project,
      brief: input.brief,
      model,
      rolePolicy: READ_ONLY,
      returns: CoordinatorRouteSchema,
    },
  };
}

export const bindWarmMakerThread = Effect.fn("team.bindWarmMakerThread")(function* (
  thread: WorkflowAgent.AgentThread,
): Effect.fn.Return<WarmMakerThreadHandle, never, RunContext> {
  const { runId } = yield* RunContext;
  return thread.environment === undefined
    ? { runId, threadId: thread.threadId }
    : { runId, threadId: thread.threadId, environment: thread.environment };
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
  const { runId } = yield* RunContext;
  if (input.thread !== undefined) {
    if (input.thread.runId !== runId) {
      return yield* teamError("RUN_MISMATCH", `${runId}!=${input.thread.runId}`);
    }
    if (input.rolePolicy !== undefined) {
      return yield* teamError("IMMUTABLE_ROLE", input.thread.threadId);
    }
    for (const [k, v] of Object.entries(input)) {
      if (v !== undefined && FORBIDDEN_ON_CONTINUE.has(k)) {
        return yield* teamError("IMMUTABLE_THREAD_OPTION", k);
      }
    }
    const { threadId, environment } = input.thread;
    const { thread: _t, rolePolicy: _rp, ...cont } = input;
    return {
      ...cont,
      thread: environment === undefined ? { threadId } : { threadId, environment },
    };
  }
  const { stagingDir, rolePolicy, thread: _unused, ...rest } = input;
  const model = yield* requireEffort(rest.model, "maker");
  const isClaude =
    WorkflowAgents.modelFamilyOf(undefined, model.instanceId, model.model) === "claude";
  const trimmed = stagingDir?.trim();
  if (!rolePolicy && isClaude && !trimmed) return yield* teamError("UNSAFE_PATH", "stagingDir");
  const def: WorkflowRolePolicy = isClaude
    ? {
        writeRoots: [trimmed!],
        disallowedTools: ["Bash", "PowerShell"],
        allowWorkflowControl: false,
      }
    : { allowWorkflowControl: false };
  return { ...rest, rolePolicy: rolePolicy ?? def };
});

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
    launch: WorkflowAgent.AgentOptions<CriticVerdict, CriticVerdict>,
  ) => Effect.Effect<R, E, C>;
}) {
  const failedChecks = input.checks
    .filter((c) => c.blocking !== false && !c.result.passed)
    .map((c) => c.label);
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
  const result = input.invoke ? yield* input.invoke(launch) : undefined;
  return { skipped: false as const, failedChecks: [] as readonly string[], launch, result };
});
