// Who may ask for which Git review. A thread reviews its own checkouts and its workers'; after a
// handover its successor may request that one review, and nothing else its predecessor could reach.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpGitReviewInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import {
  countRoundsUsed,
  describePriorVerdicts,
  isSameCheckout,
  isSameSlice,
  limitingHistory,
  listReviewTransfers,
  MAX_REVIEW_ROUNDS,
  priorReviewRefusal,
  recordReviewTransfer,
  type ReviewAttempt,
  type ReviewHistory,
  type ReviewTransfer,
  revokeReviewTransfers,
  reviewRoundRefusal,
  transferMismatch,
} from "../jeongu/reviewTransfer.ts";
import { parseVerdict } from "../orchestration-v2/ProposalGate.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { PLAIN_REVIEW_FORMAT } from "./delegatedTaskModes.ts";
import {
  assembleGitReviewBrief,
  isAncestorCommit,
  isWithinRoots,
  type PreReviewScript,
  readServerReviewBrief,
  resolveGitReview,
  type ResolvedGitReview,
} from "./gitReviewBrief.ts";
import { type McpInvocationScope, requireThreadScope } from "./McpInvocationContext.ts";

const refuse = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Unable to read the records of this review.",
  });

const refuseHeldElsewhere = ({ toThreadId }: ReviewTransfer) =>
  refuse(
    `Thread ${toThreadId} holds this review now. Take it back with t3_thread_transfer before you request it.`,
  );
const isActive = ({ state }: ReviewTransfer) => state === "active";
const isHeldBy = (threadId: ThreadId) => (transfer: ReviewTransfer) =>
  isActive(transfer) && transfer.toThreadId === threadId;

export interface PreparedReview {
  readonly brief: string;
  /**
   * Runs the dispatch only if the thread still holds the review and no other round of it runs.
   * One at a time, so two requests can never both start.
   */
  readonly admit: <A, E, R>(
    dispatch: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | OrchestratorMcpFailure, R>;
}

interface PlainReviewRound {
  /** The thread that asked for the review. */
  readonly threadId: ThreadId;
  /** The thread a new review will run in, as in `prepare`. */
  readonly reviewThreadId?: ThreadId;
  /** The reviewer that a message would start again. */
  readonly followUpTo?: ThreadId;
}

export class ReviewHandoff extends Context.Service<
  ReviewHandoff,
  {
    readonly prepare: (input: {
      readonly environmentId: EnvironmentId;
      readonly thread: OrchestrationV2AppThread;
      readonly project: Project | undefined;
      readonly gitReview: OrchestratorMcpGitReviewInput;
      readonly preReviewScripts: ReadonlyArray<PreReviewScript>;
      /** The thread the review will run in, so a retry of the same call is not its own duplicate. */
      readonly reviewThreadId: ThreadId;
    }) => Effect.Effect<PreparedReview, OrchestratorMcpFailure>;
    /** Refuses another plain review, or follow-up to a reviewer, once the user has to step in. */
    readonly checkPlain: (input: PlainReviewRound) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** Runs the dispatch of a plain review if `checkPlain` allows it, one at a time. */
    readonly admitPlain: (input: PlainReviewRound) => PreparedReview["admit"];
    readonly handOver: (
      scope: McpInvocationScope,
      input: {
        readonly targetThreadId: ThreadId;
        readonly gitReview: OrchestratorMcpGitReviewInput;
      },
    ) => Effect.Effect<ReviewTransfer, OrchestratorMcpFailure>;
    readonly takeBack: (
      scope: McpInvocationScope,
      targetThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ReviewTransfer>, OrchestratorMcpFailure>;
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ReviewTransfer>, OrchestratorMcpFailure>;
  }
>()("t3/mcp/ReviewHandoff") {}

/** Launching or forking a thread is stamped by the server, so no caller can claim it afterwards. */
const continues = (
  target: OrchestrationV2AppThread,
  source: OrchestrationV2AppThread,
  environmentId: EnvironmentId,
): boolean =>
  (target.launchedFrom?.threadId === source.id &&
    (target.launchedFrom.environmentId ?? environmentId) === environmentId) ||
  (target.lineage.relationshipToParent === "fork" &&
    target.lineage.parentThreadId === source.id &&
    target.lineage.sideChat !== true);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const sql = yield* SqlClient.SqlClient;
  const oneAtATime = yield* Semaphore.make(1);

  const stored = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.tapError((cause) => Effect.logWarning("review-handoff.store-failed", { cause })),
      Effect.mapError(unavailable),
    );
  const transfersOf = (threadId: ThreadId) => stored(listReviewTransfers(threadId));
  const heldBy = (threadId: ThreadId) =>
    Effect.map(transfersOf(threadId), (all) => all.filter(isHeldBy(threadId)));
  const readThread = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, []).pipe(
      Effect.map(({ thread }) => thread),
      Effect.option,
      Effect.map(Option.filter((thread) => thread.deletedAt === null)),
      Effect.map(Option.getOrUndefined),
    );
  const readTasks = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["subagents"]).pipe(
      Effect.map(({ subagents }) => subagents.filter((task) => task.threadId === threadId)),
      Effect.mapError(unavailable),
    );

  const reachOf = Effect.fn("ReviewHandoff.reachOf")(function* (
    thread: OrchestrationV2AppThread,
    project: Project | undefined,
  ) {
    const own = [project?.workspaceRoot, thread.worktreePath ?? undefined].filter(
      (root): root is string => typeof root === "string" && root.length > 0,
    );
    const childThreadIds = new Set(
      (yield* readTasks(thread.id)).flatMap((task) => task.childThreadId ?? []),
    );
    const children: Array<string> = [];
    for (const childThreadId of childThreadIds) {
      const child = yield* readThread(childThreadId);
      if (
        child !== undefined &&
        child.projectId === thread.projectId &&
        child.lineage.parentThreadId === thread.id &&
        child.lineage.relationshipToParent === "subagent" &&
        child.worktreePath !== null &&
        child.worktreePath.length > 0
      ) {
        children.push(child.worktreePath);
      }
    }
    return { own, children };
  });

  /**
   * Every handover and round of this range, by any thread that has held it. The finish line does
   * not matter here: another copy of it must not buy the same commits another holder or round.
   */
  const historyOf = Effect.fn("ReviewHandoff.historyOf")(function* (
    threadId: ThreadId,
    review: ResolvedGitReview,
  ) {
    // One checkout can carry several slices: a range that ended below this one was an earlier slice.
    const overlaps = (range: Pick<ReviewTransfer, "checkout" | "baseSha" | "headSha">) =>
      !isSameCheckout(range, review)
        ? Effect.succeed(false)
        : range.baseSha === review.baseSha
          ? Effect.succeed(true)
          : Effect.map(
              isAncestorCommit(review.checkout, range.headSha, review.baseSha),
              (isEarlier) => !isEarlier,
            );
    const transfers = new Map<number, ReviewTransfer>();
    const attempts: Array<ReviewAttempt> = [];
    const holders = new Set([threadId]);
    // A holder added while this runs is visited too, which follows the review through every hand.
    for (const holder of holders) {
      for (const past of yield* transfersOf(holder)) {
        if (transfers.has(past.id) || !(yield* overlaps(past))) continue;
        transfers.set(past.id, past);
        holders.add(past.originThreadId).add(past.fromThreadId).add(past.toThreadId);
      }
      for (const task of yield* readTasks(holder)) {
        if (task.origin !== "app_owned" || task.childThreadId === null) continue;
        const brief = readServerReviewBrief(task.prompt);
        if (brief === undefined || !(yield* overlaps(brief))) continue;
        const active = isOrchestrationV2WorkActive(task.status);
        const verdict = parseVerdict(task.result);
        // An interrupted reviewer that gave no verdict spends no round.
        if (!active && task.status !== "completed" && verdict === null) continue;
        attempts.push({
          reviewThreadId: task.childThreadId,
          sameSlice: brief.baseSha === review.baseSha && isSameSlice(brief, review),
          round: brief.round,
          headSha: brief.headSha,
          active,
          verdict,
        });
      }
    }
    return {
      attempts,
      transfers: [...transfers.values()].toSorted((left, right) => left.id - right.id),
    } satisfies ReviewHistory;
  });

  /** No slice names a plain review, so its rounds count from the user's last message instead. */
  const checkPlain = Effect.fn("ReviewHandoff.checkPlain")(function* (input: PlainReviewRound) {
    const { threadId, reviewThreadId, followUpTo } = input;
    const { subagents, messages } = yield* threads
      .getThreadRecords(threadId, ["subagents", "messages"], { messageRoles: ["user"] })
      .pipe(Effect.mapError(unavailable));
    const tasks = subagents.filter(
      (task) => task.threadId === threadId && task.origin === "app_owned",
    );
    const reviewerOf = (task: (typeof tasks)[number]) => task.childThreadId ?? task.id;
    const plain = new Set<string>(
      tasks.filter(({ prompt }) => prompt.endsWith(PLAIN_REVIEW_FORMAT)).map(reviewerOf),
    );
    const counted =
      followUpTo === undefined || plain.has(followUpTo) ? plain : new Set<string>([followUpTo]);
    const userWroteAt = Math.max(
      0,
      ...messages
        .filter(
          (message) =>
            message.threadId === threadId &&
            message.createdBy === "user" &&
            message.scheduledTaskId === undefined,
        )
        .map(({ createdAt }) => DateTime.toEpochMillis(createdAt)),
    );
    const rounds = tasks.flatMap((task) => {
      const reviewer = reviewerOf(task);
      if (!counted.has(reviewer) || reviewer === reviewThreadId) return [];
      // A message to a running reviewer joins its round.
      if (isOrchestrationV2WorkActive(task.status)) return followUpTo === undefined ? [1] : [];
      const verdict = parseVerdict(task.result);
      if (verdict === "ACCEPT" || (verdict === null && task.status !== "completed")) return [];
      if (task.completedAt !== null && DateTime.toEpochMillis(task.completedAt) < userWroteAt)
        return [];
      return [verdict === null ? 1 : (readServerReviewBrief(task.prompt)?.round ?? 1)];
    });
    if (Math.max(rounds.length, ...rounds) >= MAX_REVIEW_ROUNDS)
      return yield* refuse(
        "Two reviews since the user last wrote in this thread were not accepted or are still running, which is the limit whatever their role. Take the open findings to the user. The next round can start once they reply here.",
      );
  });

  const readProject = (projectId: ProjectId) =>
    projects
      .getById(projectId)
      .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(unavailable));

  /** The handover that lets this thread request the review, checked against what it recorded. */
  const heldTransfer = Effect.fn("ReviewHandoff.heldTransfer")(function* (
    thread: OrchestrationV2AppThread,
    environmentId: EnvironmentId,
    review: ResolvedGitReview,
    { transfers }: ReviewHistory,
  ) {
    const held = review.direct ? transfers.filter(isHeldBy(thread.id)) : yield* heldBy(thread.id);
    const transfer =
      held.find((candidate) => isSameSlice(candidate, review)) ??
      held.find((candidate) => isSameCheckout(candidate, review)) ??
      held[0];
    if (transfer === undefined) {
      return review.direct
        ? undefined
        : yield* refuse("gitReview.repo resolves outside this thread's workspace roots.");
    }
    if (transfer.environmentId !== environmentId || transfer.projectId !== thread.projectId)
      return yield* refuse("This review was handed over in another project or environment.");
    // A thread's own checkout needs no handover to open; it still carries the slice's rounds.
    if (review.direct) return transfer;
    const mismatch = transferMismatch(transfer, review);
    if (mismatch !== undefined)
      return yield* refuse(
        `This is not the review handed to this thread: ${mismatch}. Request it exactly as handed over, or review a repair in a worktree of your own worker.`,
      );
    const origin = yield* readThread(transfer.originThreadId);
    const reach =
      origin === undefined || origin.projectId !== transfer.projectId
        ? undefined
        : yield* reachOf(origin, yield* readProject(origin.projectId));
    if (
      reach === undefined ||
      !(yield* isWithinRoots(review.checkout, [...reach.own, ...reach.children]))
    )
      return yield* refuse(
        "This handover is stale: the thread it came from can no longer review that checkout.",
      );
    return transfer;
  });

  return ReviewHandoff.of({
    prepare: Effect.fn("ReviewHandoff.prepare")(function* (input) {
      const { thread, environmentId } = input;
      const reach = yield* reachOf(thread, input.project);
      const review = yield* resolveGitReview(input.gitReview, reach.own, {
        extraWorktreeRoots: reach.children,
        inherited: yield* heldBy(thread.id),
        projectWorkspaceRoot: input.project?.workspaceRoot,
      });
      const check = Effect.gen(function* () {
        const all = yield* historyOf(thread.id, review);
        const transfer = yield* heldTransfer(thread, environmentId, review, all);
        const elsewhere = transfer === undefined ? all.transfers.find(isActive) : undefined;
        if (elsewhere !== undefined) return yield* refuseHeldElsewhere(elsewhere);
        const history = limitingHistory({
          ...all,
          attempts: all.attempts.filter(
            ({ reviewThreadId }) => reviewThreadId !== input.reviewThreadId,
          ),
        });
        const refusal = reviewRoundRefusal({ transfer, target: review, history });
        return refusal === undefined
          ? describePriorVerdicts(history.attempts)
          : yield* refuse(refusal);
      });
      const priorVerdicts = yield* check;
      const brief = yield* assembleGitReviewBrief(review, {
        preReviewScripts: input.preReviewScripts,
        priorVerdicts,
      });
      return {
        brief,
        admit: (dispatch) => oneAtATime.withPermits(1)(Effect.andThen(check, dispatch)),
      };
    }),
    checkPlain,
    admitPlain: (input) => (dispatch) =>
      oneAtATime.withPermits(1)(Effect.andThen(checkPlain(input), dispatch)),
    handOver: Effect.fn("ReviewHandoff.handOver")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "t3_thread_transfer");
      const [caller, target] = yield* Effect.all([
        readThread(scope.thread.threadId),
        readThread(input.targetThreadId),
      ]);
      if (caller === undefined || target === undefined)
        return yield* refuse(`Thread ${input.targetThreadId} was not found in this environment.`);
      if (target.projectId !== caller.projectId)
        return yield* refuse("A review can only be handed to a thread in the same project.");
      if (!continues(target, caller, scope.environmentId))
        return yield* refuse(
          `Thread ${target.id} does not continue this one: hand a review only to a thread you launched or forked here.`,
        );
      const project = yield* readProject(caller.projectId);
      const reach = yield* reachOf(caller, project);
      const review = yield* resolveGitReview(input.gitReview, reach.own, {
        extraWorktreeRoots: reach.children,
        inherited: yield* heldBy(caller.id),
        projectWorkspaceRoot: project?.workspaceRoot,
      });
      return yield* oneAtATime.withPermits(1)(
        Effect.gen(function* () {
          const history = yield* historyOf(caller.id, review);
          const held = yield* heldTransfer(caller, scope.environmentId, review, history);
          const replaced = history.transfers.filter(isActive);
          const elsewhere =
            held === undefined
              ? replaced.find(
                  ({ originThreadId, fromThreadId }) =>
                    originThreadId !== caller.id && fromThreadId !== caller.id,
                )
              : undefined;
          if (elsewhere !== undefined) return yield* refuseHeldElsewhere(elsewhere);
          const roundsUsed = Math.max(countRoundsUsed(history), review.round - 1);
          const cited = history.transfers.findLast(
            (past) => past.priorReview !== null && past.roundsUsed === roundsUsed,
          );
          const priorReview = review.priorReview ?? cited?.priorReview ?? null;
          const forged = held && priorReviewRefusal(held, priorReview, roundsUsed);
          if (forged !== undefined) return yield* refuse(forged);
          if (roundsUsed >= MAX_REVIEW_ROUNDS)
            return yield* refuse(
              "Both review rounds of this slice are used; none is left to hand over.",
            );
          return yield* stored(
            recordReviewTransfer(
              {
                environmentId: scope.environmentId,
                projectId: caller.projectId,
                originThreadId: (held ?? replaced[0])?.originThreadId ?? caller.id,
                fromThreadId: caller.id,
                toThreadId: target.id,
                checkout: review.checkout,
                baseSha: review.baseSha,
                headSha: review.headSha,
                anchorKind: review.anchorKind,
                anchorPath: review.anchorPath,
                anchorSha: review.anchorSha,
                roundsUsed,
                priorReview,
              },
              replaced.map(({ id }) => id),
            ),
          );
        }),
      );
    }),
    takeBack: Effect.fn("ReviewHandoff.takeBack")(function* (callerScope, targetThreadId) {
      const scope = yield* requireThreadScope(callerScope, "t3_thread_transfer");
      const revoked = yield* oneAtATime.withPermits(1)(
        stored(revokeReviewTransfers(scope.thread.threadId, targetThreadId)),
      );
      return revoked.length === 0
        ? yield* refuse(`Thread ${targetThreadId} holds no review from this thread.`)
        : revoked;
    }),
    list: transfersOf,
  });
});

export const layer = Layer.effect(ReviewHandoff, make);
