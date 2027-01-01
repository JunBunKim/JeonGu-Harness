// The steps that involve someone else: an agent that returns data, and a person who answers.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Activity from "effect/workflow/Activity";
import * as DurableDeferred from "effect/workflow/DurableDeferred";

import {
  computeReviewRevisionHash,
  extractReviewCardData,
  type ReviewCoverage,
  stampReviewProvenance,
} from "../jeongu/workflowReview.ts";
import { computeRolePolicyEnforcementTier } from "../jeongu/workflowRolePolicy.ts";
import type { WorkflowStepAuditRecord } from "../jeongu/workflowStepAudit.ts";
import { boundLogId, getFsErrorCode } from "../jeongu/workflowLogFields.ts";
import { checkOptions, durationOf } from "./options.ts";
import { computePauseAwareDeadline, OPEN_WAIT_RECHECK_MS } from "./humanWaitBudget.ts";
import { stepReferences } from "./runReferences.ts";
import {
  claim,
  type InRun,
  journaled,
  jsonSchemaOf,
  RunContext,
  step,
  type StepFailed,
  text,
  waitAs,
  wakeOf,
} from "./workflow.ts";
import type { IssueAddress } from "./WorkflowForge.ts";
import {
  type AgentLaunch,
  agentMessageId,
  type AgentModel,
  AgentResult,
  AgentTurn,
  modelFamilyOf,
  type WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { WorkflowInputError } from "./Workflows.ts";

/** A thread an agent step ran in, to hand to a later step that should continue it. */
export interface AgentThread {
  readonly threadId: string;
  /** The linked environment it is in. Absent for this one. */
  readonly environment?: string | undefined;
}

const CORRECTIONS = 2;
// Reads of a linked turn's result that may fail in a row before the step gives the turn up. Each
// is one round of the link's own retries, as many as it took to give up before reads were repeated.
const LOST_READS = 4;
const DEFAULT_MAX_PAUSE_MS = Duration.toMillis("24 hours");

const nonNegativeFiniteMillis = (label: string, input: Duration.Input): number => {
  const ms =
    typeof input === "number" && input < 0 ? -1 : Duration.toMillis(durationOf(label, input));
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error(`${label} must be a non-negative finite duration.`);
  return ms;
};

export interface AgentOptions<A, I> extends AgentLaunch {
  readonly brief: string;
  readonly coverage?: ReviewCoverage;
  /** The new thread's title. `<workflow>: <step>` by default. */
  readonly title?: string;
  readonly returns?: Schema.Codec<A, I>;
  readonly model?: AgentModel;
  readonly project?: string;
  readonly environment?: string;
  readonly thread?: AgentThread;
  /**
   * The issue this job is about. Its thread shows the issue, and the issue's page lists the
   * thread. Only for a thread on this server, not one in a linked `environment`.
   */
  readonly issue?: IssueAddress;
  /** How long the agent has. Past it the thread is stopped and the step has failed. */
  readonly timeout?: Duration.Input;
  /** Maximum time human approval, secret, and proposal waits can pause `timeout`. Default `"24 hours"`. */
  readonly maxPause?: Duration.Input;
  /**
   * Let the agent end a turn without its `returns` and answer from a later one, as an agent does
   * that waits to be woken: by a pull request it watches, by work it left running. Only when
   * its thread has done nothing for this long is it asked for the result. Without it, a turn
   * that ends without the result is asked at once.
   */
  readonly quiet?: Duration.Input;
  /** Refuse launching when the target model belongs to this family or an unrecognized family. */
  readonly excludeFamily?: string;
  /** Whether a dead turn (`ending: "failed"`) gets one silent retry on a fresh thread. Default `true`. */
  readonly retryDeadTurn?: boolean;
}

type Attempt<A> =
  | { readonly outcome: "done"; readonly value: A; readonly thread: AgentThread }
  | { readonly outcome: "failed"; readonly reason: string; readonly thread?: AgentThread };

const AGENT_OPTIONS = [
  "brief",
  "coverage",
  "returns",
  "model",
  "project",
  "environment",
  "thread",
  "issue",
  "timeout",
  "maxPause",
  "quiet",
  "title",
  "workspace",
  "runtimeMode",
  "interactionMode",
  "rolePolicy",
  "excludeFamily",
  "retryDeadTurn",
];

// What only shapes a new thread: a continued one keeps its project, machine, model and modes.
const NEW_THREAD_OPTIONS = [
  "project",
  "environment",
  "model",
  "title",
  "workspace",
  "runtimeMode",
  "interactionMode",
  "rolePolicy",
  "excludeFamily",
] as const;

/** What the engine needs to see one turn of an agent step through to its end. */
export const TurnWatch = Schema.Struct({
  agent: Schema.Struct({
    step: Schema.String,
    turn: AgentTurn,
    startedAt: Schema.optional(Schema.Number),
    timeoutMs: Schema.optional(Schema.Number),
    maxPauseMs: Schema.optional(Schema.Number),
    quietMs: Schema.optional(Schema.Number),
    owesOutput: Schema.Boolean,
    onFailure: Schema.Literals(["pause", "return"]),
  }),
});
export type TurnWatch = typeof TurnWatch.Type;

/** How a watched turn ended: its result, or why it could not be read, which pauses the run. */
export const TurnEnd = Schema.Union([
  Schema.Struct({ result: AgentResult }),
  Schema.Struct({ lost: Schema.String }),
]);
export type TurnEnd = typeof TurnEnd.Type;

/** The turn's result, or its thread stopped when the step's time is up. */
export const settleTurn = Effect.fn("workflow.agent.settle")(function* ({
  agent: watch,
}: TurnWatch): Effect.fn.Return<TurnEnd, never, WorkflowAgents> {
  const agents = yield* WorkflowAgents;
  const { turn, startedAt } = watch;
  const threadOf = { threadId: turn.threadId, environment: turn.environment };
  // A linked machine out of reach says nothing about its turn, so a step that returns its
  // failure keeps watching the same turn. Reads that fail in a row are counted, and one that saw
  // the turn at work first starts the count again. Past the count the step has failed with its
  // turn left alone: stopping it then would stop a healthy turn the moment the link is back.
  const outOfReach = (error: WorkflowAgentError) =>
    turn.environment !== undefined && error.final !== true;
  let lostReads = 0;
  const resultOf = (quiet: number | undefined) =>
    agents.result(turn, { quiet: quiet === undefined ? undefined : Duration.millis(quiet) }).pipe(
      watch.onFailure === "pause"
        ? Function.identity
        : Function.flow(
            Effect.retry({
              while: (error) => {
                if (!outOfReach(error)) return false;
                lostReads = error.reached === true ? 1 : lostReads + 1;
                return lostReads < LOST_READS;
              },
            }),
            Effect.catch((error) =>
              Effect.succeed<AgentResult>(
                outOfReach(error)
                  ? {
                      ending: "unreadable",
                      detail: `${text(error)}; its turn may still be running`,
                      reply: "",
                    }
                  : { ending: "failed", detail: text(error), reply: "" },
              ),
            ),
          ),
    );
  const settled = Effect.gen(function* () {
    if (watch.timeoutMs === undefined || startedAt === undefined) {
      return yield* resultOf(watch.quietMs);
    }
    const limit = Duration.millis(watch.timeoutMs);
    if (watch.maxPauseMs === undefined) {
      const left = startedAt + watch.timeoutMs - (yield* Clock.currentTimeMillis);
      if (left > 0) {
        const result = yield* resultOf(watch.quietMs).pipe(
          Effect.timeoutOption(Duration.millis(left)),
        );
        if (Option.isSome(result)) return result.value;
      }
    } else {
      const { timeoutMs, maxPauseMs } = watch;
      let warnedReadError = false;
      let warnedWakeError = false;
      const warnWakeError = Effect.fnUntraced(function* () {
        if (warnedWakeError) return;
        warnedWakeError = true;
        yield* Effect.logWarning("Could not watch workflow agent human waits", {
          threadId: turn.threadId,
        });
      });
      const deadlineBudget = Effect.fnUntraced(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const wallLeft = startedAt + timeoutMs - nowMs;
        if (wallLeft > 0) return Effect.sleep(Duration.millis(wallLeft));
        const hardDeadline = startedAt + timeoutMs + maxPauseMs;
        if (hardDeadline <= nowMs) return;
        const wake = agents.prepareHumanWaitWake
          ? yield* agents.prepareHumanWaitWake(turn).pipe(Effect.catch(warnWakeError))
          : undefined;
        const intervals = yield* agents.humanWaitIntervals(turn, startedAt).pipe(
          Effect.asSome,
          Effect.catch((cause) => {
            if (warnedReadError) return Effect.succeedNone;
            warnedReadError = true;
            return Effect.logWarning("Could not read workflow agent human waits", {
              threadId: turn.threadId,
              cause,
            }).pipe(Effect.as(Option.none()));
          }),
        );
        const readAt = yield* Clock.currentTimeMillis;
        if (hardDeadline <= readAt) return;
        if (Option.isNone(intervals)) {
          return Effect.sleep(
            Duration.millis(Math.max(1, Math.min(hardDeadline - readAt, OPEN_WAIT_RECHECK_MS))),
          );
        }
        const budget = computePauseAwareDeadline({
          startedAtMs: startedAt,
          timeoutMs,
          maxPauseMs,
          nowMs: readAt,
          intervals: intervals.value,
        });
        if (budget.expired) return;
        const timer = Effect.sleep(Duration.millis(budget.nextWakeMs));
        if (!budget.hasOpenWait || !wake) return timer;
        // A failed stream leaves the original timer running, even if it fails just before the cap.
        return Effect.raceFirst(
          timer,
          wake.pipe(Effect.catch(() => Effect.andThen(warnWakeError(), Effect.never))),
        );
      });
      let nextWake = yield* deadlineBudget();
      if (nextWake) {
        const deadline = Effect.gen(function* () {
          while (nextWake) {
            yield* nextWake;
            nextWake = yield* deadlineBudget();
          }
        });
        const res = yield* resultOf(watch.quietMs).pipe(
          Effect.asSome,
          Effect.raceFirst(Effect.as(deadline, Option.none<AgentResult>())),
        );
        if (Option.isSome(res)) return res.value;
      }
    }
    // A stop that still fails pauses the run, so resuming tries the stop again. A step that
    // returns its failure says the turn may still be running.
    const stopping = agents
      .interrupt(
        { ...threadOf, turnId: turn.turnId },
        { reason: "Its workflow step ran out of time" },
      )
      .pipe(Effect.retry({ times: 2 }));
    const stop: "stopped" | "ended" | "failed" = yield* watch.onFailure === "pause"
      ? stopping
      : stopping.pipe(Effect.orElseSucceed(() => "failed" as const));
    const late = `it was not done after ${Duration.format(limit)}`;
    if (stop === "ended") {
      // The turn ended before it could be stopped, maybe long ago, as a run that resumes late
      // finds it. What it left is the answer when it is one, read in bounded time: the read can
      // follow a restart continuation that is still running.
      const read = yield* resultOf(undefined).pipe(Effect.timeoutOption("5 seconds"));
      if (Option.isSome(read)) {
        const ended = read.value;
        if (ended.ending !== "completed" || !watch.owesOutput || ended.output !== undefined) {
          return ended;
        }
        // Stopping the later turn it may answer from could stop someone else's.
        return {
          ending: "stopped" as const,
          detail: `${late}: its turn ended without its result, and the agent may still be at work on its thread`,
          reply: "",
        };
      }
    }
    return {
      ending: "stopped" as const,
      detail: `${late}${stop === "stopped" ? "" : ", and its turn could not be stopped"}`,
      reply: "",
    };
  });
  return yield* settled.pipe(
    Effect.map((result): TurnEnd =>
      result.ending === "unreadable" && watch.onFailure === "pause"
        ? { lost: result.detail }
        : { result },
    ),
    Effect.catch((error) => Effect.succeed<TurnEnd>({ lost: text(error) })),
  );
});

// An agent turn's wait takes no signal from outside: only the engine's watch ends it.
const NOTHING_FITS = WorkflowStore.jsonText({ not: {} });
// A result journaled when the wait for a turn still ran inside its activity, which kept the
// engine from stopping, and every workflow call with it, until the turn ended.
const Opened = Schema.Union([AgentResult, Schema.Struct({ ending: Schema.Literal("watching") })]);
// "even" skips to the next even round. A resume journaled as void, before "even" existed, went on
// to the round right after it, and its replay must too.
const Resumed = Schema.Union([Schema.Literal("even"), Schema.Void]);
const decodeTurnEnd = Schema.decodeUnknownEffect(Schema.toCodecJson(TurnEnd));
const encodeWatch = Schema.encodeEffect(Schema.toCodecJson(TurnWatch));

const coverageHash = (coverage?: ReviewCoverage) =>
  coverage
    ? computeReviewRevisionHash(coverage).pipe(Effect.orElseSucceed(() => null))
    : Effect.succeed(null);

const auditWithCoverage = Effect.fn("workflow.auditWithCoverage")(function* (
  run: RunContext["Service"],
  coverage: ReviewCoverage | undefined,
  beforeHash: string | null,
  entry: WorkflowStepAuditRecord,
) {
  const afterHash = yield* coverageHash(coverage);
  yield* run.recordStepAudit({
    ...entry,
    checkedRevisionHash: beforeHash === afterHash ? beforeHash : null,
    mutatedDuringCheck: beforeHash !== null && afterHash !== null && beforeHash !== afterHash,
  });
});

const attempt = Effect.fn("workflow.agent")(function* <A, I>(
  name: string,
  options: AgentOptions<A, I>,
  /** What a failure does: pause the run at this step, or come back as the step's answer. */
  onFailure: "pause" | "return",
): Effect.fn.Return<Attempt<A>, StepFailed, InRun> {
  checkOptions(`agent("${name}")`, options, AGENT_OPTIONS);
  if (options.excludeFamily !== undefined && typeof options.excludeFamily !== "string") {
    return yield* Effect.die(new Error(`agent("${name}")'s \`excludeFamily\` must be text.`));
  }
  if (options.retryDeadTurn !== undefined && typeof options.retryDeadTurn !== "boolean") {
    return yield* Effect.die(
      new Error(`agent("${name}")'s \`retryDeadTurn\` must be true or false.`),
    );
  }
  if (options.thread !== undefined) {
    const shaping = NEW_THREAD_OPTIONS.filter((key) => options[key] !== undefined);
    if (shaping.length > 0) {
      return yield* Effect.die(
        new Error(
          `agent("${name}") continues \`thread\`, which keeps how it started. Drop ${shaping.map((key) => `\`${key}\``).join(", ")}.`,
        ),
      );
    }
  }
  const run = yield* claim(name);
  const agents = yield* WorkflowAgents;
  const outputSchema =
    options.returns === undefined ? undefined : jsonSchemaOf(options.returns, true);
  // Only a turn asked for a result can owe one from a later turn.
  const quiet =
    options.quiet === undefined || outputSchema === undefined
      ? undefined
      : durationOf(`agent("${name}")'s quiet`, options.quiet);
  const outputCodec =
    options.returns === undefined ? undefined : Schema.toCodecJson(options.returns);
  const decodeOutput = outputCodec === undefined ? undefined : Schema.decodeEffect(outputCodec);
  const timeoutMs =
    options.timeout === undefined
      ? undefined
      : nonNegativeFiniteMillis(`agent("${name}")'s \`timeout\``, options.timeout);
  const maxPauseOptionMs =
    options.maxPause === undefined
      ? undefined
      : nonNegativeFiniteMillis(`agent("${name}")'s \`maxPause\``, options.maxPause);
  const maxPauseMs =
    timeoutMs === undefined ? undefined : (maxPauseOptionMs ?? DEFAULT_MAX_PAUSE_MS);
  const threadOf = (turn: AgentTurn): AgentThread => ({
    threadId: turn.threadId,
    ...(turn.environment === undefined ? {} : { environment: turn.environment }),
  });
  const launch: AgentLaunch | undefined =
    options.workspace === undefined &&
    options.runtimeMode === undefined &&
    options.interactionMode === undefined &&
    options.rolePolicy === undefined
      ? undefined
      : {
          workspace: options.workspace,
          runtimeMode: options.runtimeMode,
          interactionMode: options.interactionMode,
          rolePolicy: options.rolePolicy,
        };
  // What the agent's thread touches, its issue and the pull requests it links, is this step's.
  const touches = stepReferences(run.store, run.runId, name);
  const keyOf = (key: string) => `${run.runId}/${name}/${key}`;
  const start = (key: string, prompt: string, thread: AgentThread | undefined) =>
    agents
      .start({
        key: keyOf(key),
        origin: { runId: run.runId, workflow: run.workflow, step: name },
        title: options.title ?? `${run.workflow}: ${name}`,
        // Only the step's own `thread` is refused them; a correction on the thread it made is not.
        launch: thread === undefined || thread === options.thread ? launch : undefined,
        prompt,
        outputSchema,
        model: options.model,
        project: options.project,
        environment: thread === undefined ? options.environment : thread.environment,
        thread: thread?.threadId,
        issue: options.issue,
        ...(thread === undefined && options.excludeFamily !== undefined
          ? { excludeFamily: options.excludeFamily }
          : {}),
      })
      .pipe(
        Effect.provideContext(touches),
        Effect.tap((turn) =>
          run.store.stepThread(
            run.runId,
            name,
            turn.threadId,
            turn.environment ?? null,
            turn.turnId,
          ),
        ),
        Effect.zipWith(Clock.currentTimeMillis, (turn, startedAt): AgentTurn => ({
          ...turn,
          startedAt,
        })),
        // No machine, no project, no link: for a step that takes failure as an answer, that is one.
        onFailure === "pause"
          ? Function.identity
          : Effect.catch((error) =>
              Effect.succeed<AgentTurn>({ threadId: "", turnId: "", failed: text(error) }),
            ),
      );
  /**
   * The turn's result. The engine watches the turn outside the run and wakes the run once it
   * ends, so an engine that stops while an agent works is not held up by it.
   */
  const ended = Effect.fn("workflow.agent.ended")(function* (
    turn: AgentTurn,
    startedAt: number | undefined,
    round: number,
    correction: number,
  ) {
    const watch = WorkflowStore.jsonText(
      yield* encodeWatch({
        agent: {
          step: name,
          turn,
          startedAt,
          timeoutMs,
          maxPauseMs,
          quietMs: quiet === undefined ? undefined : Duration.toMillis(quiet),
          owesOutput: outputSchema !== undefined,
          onFailure,
        },
      }).pipe(Effect.orDie),
    );
    const first = `agent/${name}/${round}/result/${correction}`;
    for (let lost = 0; ; lost++) {
      const at = lost === 0 ? first : `${first}/again/${lost}`;
      const wake = wakeOf(at);
      const token = yield* DurableDeferred.token(wake);
      const opened = yield* journaled(
        run,
        name,
        at,
        Opened,
        Effect.gen(function* () {
          if (lost > 0)
            yield* run.store.stepThread(
              run.runId,
              name,
              turn.threadId,
              turn.environment ?? null,
              turn.turnId,
            );
          yield* run.store.runStatus(run.runId, "waiting", `agent ${name}`);
          yield* run.store.waitOpened({
            runId: run.runId,
            name: at,
            workflow: run.workflow,
            key: undefined,
            token,
            schemaJson: NOTHING_FITS,
            requestJson: null,
            watchJson: watch,
            deadline: null,
          });
          yield* run.watchTurn(at);
          return { ending: "watching" as const };
        }),
      );
      if (opened.ending !== "watching") return opened;
      const woke = yield* DurableDeferred.await(wake);
      const end = yield* Effect.orDie(decodeTurnEnd(woke.value));
      yield* Activity.make({ name: `${at}/close`, execute: run.store.waitClosed(run.runId, at) });
      if ("result" in end) return end.result;
      // Fails the first time it is reached, which pauses the run here. Resuming the run reaches
      // it again, and the turn is watched once more.
      yield* journaled(
        run,
        name,
        `${at}/lost`,
        Schema.Void,
        Effect.flatMap(run.store.mark(run.runId, `${at}/lost`), (arrivals) =>
          arrivals > 1 ? Effect.void : Effect.fail(end.lost),
        ),
      );
    }
  });
  const done = (
    round: number,
    beforeHash: string | null,
    isLinkedEnvironment: boolean,
    produced: Schema.Json,
    auditResult: AgentResult,
    said?: string,
  ) => {
    const executedDriver = auditResult.executedDriver?.trim() || null;
    const { rolePolicy } = options;
    const enforcementTier =
      executedDriver !== null || (isLinkedEnvironment && rolePolicy !== undefined)
        ? computeRolePolicyEnforcementTier({
            driver: executedDriver,
            rolePolicy,
            isLinkedEnvironment,
          })
        : null;
    return journaled(
      run,
      name,
      `agent/${name}/${round}/done`,
      Schema.Void,
      Effect.all(
        [
          run.store.stepEnded(run.runId, name, "completed", null),
          run.store.stepResult(run.runId, name, produced, said),
          auditWithCoverage(run, options.coverage, beforeHash, {
            runId: run.runId,
            stepName: name,
            role: options.rolePolicy?.readOnly === true ? "critic" : "maker",
            executedModel: auditResult.executedModel ?? null,
            executedDriver,
            enforcementTier,
            executedFamily: modelFamilyOf(
              auditResult.executedFamily,
              null,
              auditResult.executedModel ?? auditResult.executedFamily,
            ),
            excludedFamily: options.excludeFamily ?? null,
            readOnly: options.rolePolicy?.readOnly === true,
            threadInherited: options.thread !== undefined,
            structuredVerdictJson:
              auditResult.output === undefined ? null : WorkflowStore.jsonText(auditResult.output),
            exitCode: null,
          }),
          run.store.runResumed(run.runId),
        ],
        { discard: true },
      ),
    );
  };

  for (let round = 0; ; round++) {
    // Replay reuses this round's starting revision. A fresh attempt samples its own.
    const beforeHash = options.coverage
      ? yield* journaled(
          run,
          name,
          `agent/${name}/${round}/coverage`,
          Schema.NullOr(Schema.String),
          coverageHash(options.coverage),
        )
      : null;
    let turn = yield* journaled(
      run,
      name,
      `agent/${name}/${round}/start`,
      AgentTurn,
      Effect.andThen(
        run.store.stepStarted(run.runId, name, "agent", agentMessageId(keyOf(`${round}`))),
        start(`${round}`, options.brief, options.thread),
      ),
    );
    // Counted from the step's first turn, so corrections do not buy more time.
    const startedAt = turn.startedAt;
    let problem = turn.failed === undefined ? "" : `the agent could not be started: ${turn.failed}`;
    let stopped = false;
    let died = false;
    let conclusive = false;
    for (let correction = 0; turn.failed === undefined; correction++) {
      const result = yield* ended(turn, startedAt, round, correction);
      if (result.ending !== "completed") {
        stopped = result.ending === "stopped";
        died = result.ending === "failed";
        conclusive = result.usageLimited === true || result.refused === true;
        problem = `the agent's turn was ${stopped ? "stopped" : "cut short"}: ${result.detail}`;
        break;
      }
      const isLinkedEnvironment = turn.environment !== undefined;
      if (decodeOutput === undefined) {
        yield* done(round, beforeHash, isLinkedEnvironment, result.reply, result);
        return { outcome: "done", value: result.reply as A, thread: threadOf(turn) };
      }
      // What the submitted result got wrong; undefined when nothing was submitted.
      let misfit: string | undefined;
      if (result.output !== undefined) {
        const decoded = yield* Effect.result(decodeOutput(result.output));
        if (Result.isSuccess(decoded)) {
          yield* done(round, beforeHash, isLinkedEnvironment, result.output, result, result.reply);
          return { outcome: "done", value: decoded.success, thread: threadOf(turn) };
        }
        misfit = text(decoded.failure);
      }
      problem =
        misfit === undefined
          ? "the agent did not return a result: its turn ended with none accepted"
          : `the agent's result did not fit: ${misfit}`;
      if (correction >= CORRECTIONS) break;
      // Back to the same thread: it has the context and only owes the result.
      const corrected = yield* journaled(
        run,
        name,
        `agent/${name}/${round}/correct/${correction}`,
        AgentTurn,
        Effect.andThen(
          run.store.stepMessage(
            run.runId,
            name,
            agentMessageId(keyOf(`${round}/correct/${correction}`)),
          ),
          start(
            `${round}/correct/${correction}`,
            misfit === undefined
              ? "Your turn ended without an accepted result. Do not redo the work: call `t3_submit_output` now with the result of what you did."
              : `The result you submitted does not fit: ${misfit}\nDo not redo the work: call \`t3_submit_output\` again with a corrected result.`,
            threadOf(turn),
          ),
        ),
      );
      if (corrected.failed !== undefined) {
        problem = `${problem}, and it could not be asked again: ${corrected.failed}`;
        break;
      }
      turn = corrected;
    }
    // The turn may only be out of sight, not dead: it is stopped before another does its work again.
    // A stop that does not get through pauses the run unrecorded, or gives up a step that returns.
    let lingers = false;
    if (died && turn.failed === undefined) {
      const lost = turn;
      lingers = !(yield* journaled(
        run,
        name,
        `agent/${name}/${round}/stop`,
        Schema.Boolean,
        agents
          .interrupt(
            { ...threadOf(lost), turnId: lost.turnId },
            { reason: "Its workflow step gave up on this turn" },
          )
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.as(true),
            onFailure === "pause" ? Function.identity : Effect.catch(() => Effect.succeed(false)),
          ),
      ));
      if (lingers) problem = `${problem}; its turn could not be stopped`;
    }
    // A turn that died is not the job's fault the first time: once more, on a thread of its own,
    // or on the same thread for a step that continues one, since only that thread has its project.
    // Anything else is not tried again behind a person's back: one they stopped, one that never
    // started, one a usage limit or a refusal ended, or one that did its work but gave no result.
    if (options.retryDeadTurn !== false && round % 2 === 0 && died && !lingers && !conclusive)
      continue;
    if (onFailure === "return") {
      yield* journaled(
        run,
        name,
        `agent/${name}/${round}/failed`,
        Schema.Void,
        Effect.andThen(
          run.store.stepEnded(run.runId, name, "failed", problem),
          run.store.runResumed(run.runId),
        ),
      );
      return {
        outcome: "failed",
        reason: problem,
        ...(turn.failed === undefined ? { thread: threadOf(turn) } : {}),
      };
    }
    // Fails the first time it is reached, which pauses the run here. Resuming the run reaches it
    // again, and the next round starts.
    const resumed = yield* journaled(
      run,
      name,
      `agent/${name}/${round}/pause`,
      Resumed,
      Effect.flatMap(run.store.mark(run.runId, `${name}/pause/${round}`), (arrivals) =>
        arrivals > 1 ? Effect.succeed("even" as const) : Effect.fail(problem),
      ),
      // Resuming starts the agent's job again from the top, which is a person's call.
      true,
    );
    // Odd rounds are retries. Skip the unused one so a manual resume gets its own retry.
    if ((resumed === "even" || conclusive) && round % 2 === 0) round++;
  }
});

const orPause = <A = string, I = string>(
  name: string,
  options: AgentOptions<A, I>,
): Effect.Effect<{ readonly value: A; readonly thread: AgentThread }, never, InRun> =>
  Effect.flatMap(Effect.orDie(attempt(name, options, "pause")), (result) =>
    result.outcome === "done"
      ? Effect.succeed({ value: result.value, thread: result.thread })
      : // `pause` never returns a failure: the step fails first, which pauses the run.
        Effect.die(new Error(`Agent step ${name} failed without pausing: ${result.reason}`)),
  );

/**
 * An agent doing one job in a thread a person can open. It returns data checked against `returns`,
 * or its last message without one. It starts a thread in `project`, in the linked `environment`
 * when one is named, or continues `thread` where that is. Past `timeout` it is stopped. A turn
 * that dies is tried once more, then the run pauses at this step.
 */
export const agent = Object.assign(orPause, {
  /**
   * For a workflow that decides for itself what a failed agent means: another model, another
   * machine, or stop. An agent that could not be started, died twice, stayed out of reach, ran
   * out of time or never gave its result comes back as `failed` with the reason, and the run
   * goes on.
   */
  try: <A = string, I = string>(
    name: string,
    options: AgentOptions<A, I>,
  ): Effect.Effect<Attempt<A>, never, InRun> => Effect.orDie(attempt(name, options, "return")),
});

const CheckResult = Schema.Struct({
  exitCode: Schema.Number,
  passed: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
  timedOut: Schema.Boolean,
});
type CheckResult = typeof CheckResult.Type;

const CHECK_OPTIONS = ["command", "args", "cwd", "timeout", "coverage"];
const CHECK_MAX_OUTPUT_BYTES = 32_768;

/** Deterministic CLI check step run via `ProcessRunner` (never via shell) and audited as `cli`. */
export const check = (
  name: string,
  options: {
    readonly command: string;
    readonly coverage?: ReviewCoverage;
    readonly args?: ReadonlyArray<string>;
    readonly cwd: string;
    readonly timeout?: Duration.Input;
  },
): Effect.Effect<CheckResult, never, InRun> =>
  Effect.suspend(() => {
    checkOptions(`check("${name}")`, options, CHECK_OPTIONS);
    if (typeof options.command !== "string" || options.command.trim() === "") {
      throw new Error(`check("${name}")'s \`command\` must be non-empty text.`);
    }
    if (
      options.args !== undefined &&
      (!Array.isArray(options.args) || options.args.some((arg) => typeof arg !== "string"))
    ) {
      throw new Error(`check("${name}")'s \`args\` must be a list of strings.`);
    }
    if (typeof options.cwd !== "string" || options.cwd.trim() === "") {
      throw new Error(`check("${name}")'s \`cwd\` must be non-empty text.`);
    }
    const timeout =
      options.timeout === undefined
        ? Duration.minutes(2)
        : durationOf(`check("${name}")`, options.timeout);
    return Effect.flatMap(RunContext, (run) =>
      step(
        name,
        { returns: CheckResult, retry: { times: 0 } },
        Effect.gen(function* () {
          if (run.runCheckProcess === undefined) {
            return yield* Effect.fail("ProcessRunner is unavailable for workflow check steps.");
          }
          const beforeHash = yield* coverageHash(options.coverage);
          const output = yield* run.runCheckProcess({
            command: options.command,
            args: options.args ?? [],
            cwd: options.cwd,
            shell: false,
            timeout,
            timeoutBehavior: "timedOutResult",
            outputMode: "truncate",
            maxOutputBytes: CHECK_MAX_OUTPUT_BYTES,
          });
          const exitCode = output.timedOut || output.code === null ? -1 : Number(output.code);
          yield* auditWithCoverage(run, options.coverage, beforeHash, {
            runId: run.runId,
            stepName: name,
            role: "cli",
            executedModel: null,
            executedFamily: null,
            excludedFamily: null,
            readOnly: false,
            threadInherited: false,
            structuredVerdictJson: null,
            exitCode,
          });
          return {
            exitCode,
            passed: !output.timedOut && exitCode === 0,
            stdout: output.stdout,
            stderr: output.stderr,
            timedOut: output.timedOut,
          };
        }),
      ),
    );
  });

/** A choice that says what picking it does, or that takes an answer only with a reason. */
// Types, not interfaces, so a question's request and its answer are still JSON.
export type AskChoice<Value extends string = string> = {
  readonly value: Value;
  readonly description?: string;
  readonly requireReason?: boolean;
  readonly approves?: boolean;
  /** What to show in place of `value`. */
  readonly label?: string;
  /** Why it can't be picked now. The question still lists it, and no answer may choose it. */
  readonly disabledReason?: string;
};

/** Something to look at before answering, shown on the question. */
export type AskLink = {
  readonly label: string;
  readonly url: string;
};

type ChoiceValue<C> = C extends string ? C : C extends AskChoice<infer Value> ? Value : never;

export type AskApprovalScope = "creative" | "privileged";

/** What a person answered, and who and when as the server saw it. */
export type AskAnswer<Choice extends string> = {
  readonly choice: Choice;
  readonly reason?: string;
  /** The name of the client, tool or agent thread that sent the answer. */
  readonly answeredBy?: string;
  /** The client session that sent it, for an answer given in the app. */
  readonly answeredBySession?: string;
  readonly answeredAt?: string;
  readonly humanSessionVerified?: boolean;
  readonly approvedRevisionHash?: string;
  readonly approvalScope?: AskApprovalScope;
};

const ASK_OPTIONS = [
  "title",
  "choices",
  "kind",
  "data",
  "links",
  "timeout",
  "humanOnly",
  "revisionHash",
  "approvalScope",
];
const ASK_CHOICE_OPTIONS = [
  "value",
  "description",
  "requireReason",
  "approves",
  "label",
  "disabledReason",
];
const ASK_LINK_OPTIONS = ["label", "url"];

const answeredFields = {
  answeredBy: Schema.optional(Schema.String),
  answeredBySession: Schema.optional(Schema.String),
  answeredAt: Schema.optional(Schema.String),
  humanSessionVerified: Schema.optional(Schema.Boolean),
  approvedRevisionHash: Schema.optional(Schema.String),
  approvalScope: Schema.optional(Schema.Literals(["creative", "privileged"])),
};
const givenReason = Schema.String.check(Schema.isPattern(/\S/));

const readChoice = (name: string, choice: unknown): AskChoice => {
  if (typeof choice === "string") return { value: choice };
  if (typeof choice !== "object" || choice === null) {
    throw new Error(
      `ask("${name}")'s choices are text or \`{ value, description?, requireReason?, approves? }\`.`,
    );
  }
  checkOptions(`ask("${name}")'s choice`, choice, ASK_CHOICE_OPTIONS);
  const { value, description, requireReason, approves, label, disabledReason } = choice as Record<
    string,
    unknown
  >;
  if (
    typeof value !== "string" ||
    (description !== undefined && typeof description !== "string") ||
    (label !== undefined && typeof label !== "string") ||
    (disabledReason !== undefined && typeof disabledReason !== "string") ||
    (requireReason !== undefined && typeof requireReason !== "boolean") ||
    (approves !== undefined && typeof approves !== "boolean")
  ) {
    throw new Error(
      `ask("${name}")'s choice takes \`value\`, \`description\`, \`label\` and \`disabledReason\` as text and \`requireReason\`/\`approves\` as true or false.`,
    );
  }
  return {
    value,
    ...(description === undefined || description.trim() === "" ? {} : { description }),
    ...(requireReason === true ? { requireReason } : {}),
    ...(approves === undefined ? {} : { approves }),
    ...(label === undefined ? {} : { label }),
    ...(disabledReason === undefined ? {} : { disabledReason }),
  };
};

const readLink = (name: string, link: unknown): AskLink => {
  if (typeof link === "object" && link !== null) {
    checkOptions(`ask("${name}")'s link`, link, ASK_LINK_OPTIONS);
    const { label, url } = link as Record<string, unknown>;
    if (typeof label === "string" && label.trim() !== "" && typeof url === "string") {
      const protocol = URL.parse(url)?.protocol;
      if (protocol === "https:" || protocol === "http:") return { label, url };
    }
  }
  throw new Error(`ask("${name}")'s links are \`{ label, url }\`, each with an http or https url.`);
};

/**
 * A question a person answers with one of `choices`; `None` when the timeout passes first. `data`
 * is the same facts as the title, for whatever lays the question out. `kind` is one of the
 * workflow's `asks`, which lists filter by; any other kind is asked the same and listed as Other.
 */
export const ask = <const Choices extends ReadonlyArray<string | AskChoice>>(
  name: string,
  options: {
    readonly title: string;
    readonly choices: Choices;
    readonly kind?: string;
    readonly data?: Schema.Json;
    readonly links?: ReadonlyArray<AskLink>;
    readonly timeout?: Parameters<typeof waitAs>[2]["timeout"];
    readonly humanOnly?: boolean;
    readonly revisionHash?: string;
    readonly approvalScope?: AskApprovalScope;
  },
): Effect.Effect<Option.Option<AskAnswer<ChoiceValue<Choices[number]>>>, never, InRun> =>
  Effect.suspend(() => {
    checkOptions(`ask("${name}")`, options, ASK_OPTIONS);
    const kind = options.kind;
    if (kind !== undefined && typeof kind !== "string") {
      throw new Error(
        `ask("${name}")'s kind is the name of one of the workflow's \`asks\`, as text.`,
      );
    }
    if (options.links !== undefined && !Array.isArray(options.links)) {
      throw new Error(`ask("${name}")'s links are a list of \`{ label, url }\`.`);
    }
    const { humanOnly, approvalScope, revisionHash: rawRev } = options;
    if (humanOnly !== undefined && typeof humanOnly !== "boolean") {
      throw new Error(`ask("${name}")'s humanOnly must be true or false.`);
    }
    const revisionHash = typeof rawRev === "string" ? rawRev.trim() : undefined;
    if (rawRev !== undefined && !revisionHash) {
      throw new Error(`ask("${name}")'s revisionHash must be non-empty text.`);
    }
    if (
      approvalScope !== undefined &&
      approvalScope !== "creative" &&
      approvalScope !== "privileged"
    ) {
      throw new Error(`ask("${name}")'s approvalScope must be "creative" or "privileged".`);
    }
    const choices = options.choices.map((choice) => readChoice(name, choice));
    const links = (options.links ?? []).map((link) => readLink(name, link));
    const open = choices.filter((choice) => choice.disabledReason === undefined);
    const values = open.map((choice) => choice.value);
    const needReason = open.filter((choice) => choice.requireReason).map((c) => c.value);
    const free = values.filter((value) => !needReason.includes(value));
    const answer = (picks: ReadonlyArray<string>, reason: Schema.Top) =>
      Schema.Struct({ choice: Schema.Literals(picks), reason, ...answeredFields });
    const optionalReason = answer(free, Schema.optional(Schema.String));
    const requiredReason = answer(needReason, givenReason);
    const returns =
      needReason.length === 0
        ? optionalReason
        : free.length === 0
          ? requiredReason
          : Schema.Union([optionalReason, requiredReason]);
    const described = choices.filter(
      (choice) =>
        choice.description !== undefined ||
        choice.requireReason === true ||
        choice.approves !== undefined ||
        choice.label !== undefined ||
        choice.disabledReason !== undefined,
    );
    const hasReview =
      typeof options.data === "object" &&
      options.data !== null &&
      !Array.isArray(options.data) &&
      Object.prototype.hasOwnProperty.call(options.data, "review") &&
      (options.data as Record<string, unknown>)["review"] !== undefined;
    const rawReview = hasReview ? extractReviewCardData({ data: options.data }) : null;
    if (hasReview) {
      if (options.humanOnly !== true || approvalScope === undefined) {
        throw new Error(
          `ask("${name}") with data.review requires humanOnly: true and approvalScope ("creative" | "privileged").`,
        );
      }
      if (rawReview === null) {
        throw new Error(`ask("${name}")'s data.review is invalid.`);
      }
    }
    const request = {
      title: options.title,
      // Plain values, so a client that knows no `choiceDetails` still offers every choice.
      choices: values,
      ...(described.length === 0 ? {} : { choiceDetails: described }),
      ...(links.length === 0 ? {} : { links }),
      ...(kind === undefined ? {} : { kind }),
      ...(options.data === undefined ? {} : { data: options.data }),
      ...(humanOnly === true ? { humanOnly: true } : {}),
      ...(revisionHash === undefined ? {} : { revisionHash }),
      ...(approvalScope === undefined ? {} : { approvalScope }),
    };
    const prepareRequest =
      rawReview === null
        ? undefined
        : Effect.gen(function* () {
            const run = yield* RunContext;
            const hash = yield* computeReviewRevisionHash(rawReview).pipe(
              Effect.tapError((error) =>
                Effect.logWarning("Could not hash review files", {
                  runId: boundLogId(run.runId),
                  waitName: boundLogId(name),
                  code: getFsErrorCode(error.cause) ?? "unknown",
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new WorkflowInputError({ problem: "Could not hash review files.", cause }),
              ),
              Effect.orDie,
            );
            const review = stampReviewProvenance(rawReview, yield* run.listStepAudits, hash);
            return {
              ...request,
              revisionHash: hash,
              data: {
                ...(options.data as Schema.JsonObject),
                review: review as unknown as Schema.Json,
              },
            };
          });
    return Effect.orDie(
      waitAs("ask", name, {
        returns: returns as unknown as Schema.Codec<AskAnswer<ChoiceValue<Choices[number]>>>,
        timeout: options.timeout,
        request,
        prepareRequest,
      }),
    );
  });

/**
 * Why `value` does not answer a question asked with `request`, in words that name the choice, or
 * undefined when nothing in it is missing. The wait's schema refuses it as well, in less plain words.
 */
export const answerProblem = (request: unknown, value: unknown): string | undefined => {
  const field = (from: unknown, key: string): unknown =>
    typeof from === "object" && from !== null ? (from as Record<string, unknown>)[key] : undefined;
  const choice = field(value, "choice");
  const reason = field(value, "reason");
  const details = field(request, "choiceDetails");
  if (typeof choice !== "string" || !Array.isArray(details)) return undefined;
  const closed = field(
    details.find((detail) => field(detail, "value") === choice),
    "disabledReason",
  );
  if (typeof closed === "string") return `"${choice}" can't be chosen now. ${closed}`;
  const needed = details.some(
    (detail) => field(detail, "value") === choice && field(detail, "requireReason") === true,
  );
  return needed && (typeof reason !== "string" || reason.trim() === "")
    ? `"${choice}" needs a reason. Send one with the answer.`
    : undefined;
};
