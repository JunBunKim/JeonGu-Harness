// The server's record of a pending Git review one thread handed to its successor. Only
// ReviewHandoff writes it, for the authenticated thread that holds the review, so a link, title or
// path a thread was given never stands in for a row here.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Verdict } from "../orchestration-v2/ProposalGate.ts";
import { normalizeWorkspacePath } from "./handoffIntegrity.ts";

export const MAX_REVIEW_ROUNDS = 2;

/** What one Git review covers, as the server resolved it. */
export interface ReviewTarget {
  readonly checkout: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly anchorKind: "finish line" | "pickup";
  readonly anchorPath: string;
  readonly anchorSha: string;
}

export interface ReviewTransfer extends ReviewTarget {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Whose checkout or worker's checkout this is. A successor never reaches more than it does. */
  readonly originThreadId: ThreadId;
  readonly fromThreadId: ThreadId;
  readonly toThreadId: ThreadId;
  readonly roundsUsed: number;
  readonly priorReview: string | null;
  readonly state: "active" | "superseded" | "revoked";
}

/** A review the server dispatched for a range, by any thread that has held it. */
export interface ReviewAttempt {
  readonly reviewThreadId: ThreadId;
  /** It had the same base and finish line, so it is an earlier round of the same direct review. */
  readonly sameSlice: boolean;
  readonly round: number;
  readonly headSha: string;
  readonly active: boolean;
  readonly verdict: Verdict | null;
}

export const isSamePath = (left: string, right: string): boolean => {
  const normalized = normalizeWorkspacePath(left);
  return normalized !== null && normalized === normalizeWorkspacePath(right);
};

export const isSameCheckout = (
  left: Pick<ReviewTarget, "checkout">,
  right: Pick<ReviewTarget, "checkout">,
): boolean => isSamePath(left.checkout, right.checkout);

type Slice = Pick<ReviewTarget, "checkout" | "anchorPath">;

export const isSameSlice = (left: Slice, right: Slice): boolean =>
  isSameCheckout(left, right) && isSamePath(left.anchorPath, right.anchorPath);

export interface ReviewHistory {
  readonly attempts: ReadonlyArray<ReviewAttempt>;
  /** Every handover of the range, whoever made it and whether or not it still stands. */
  readonly transfers: ReadonlyArray<ReviewTransfer>;
}

export const countRoundsUsed = ({ attempts, transfers }: ReviewHistory): number => {
  const spent = attempts.filter((attempt) => !attempt.active);
  return Math.max(
    spent.length,
    ...spent.map((attempt) => attempt.round),
    ...transfers.map((transfer) => transfer.roundsUsed),
  );
};

/**
 * What limits the next round. Once a range was handed over, every round on it counts, or a
 * handover would reset them. Before that a merge, a later slice or another finish line is a review
 * of its own, and only a verdict that asked for changes used a round.
 */
export const limitingHistory = (history: ReviewHistory): ReviewHistory =>
  history.transfers.length > 0
    ? history
    : {
        ...history,
        attempts: history.attempts.filter(
          ({ active, sameSlice, verdict }) =>
            active || (sameSlice && verdict !== null && verdict !== "ACCEPT"),
        ),
      };

export const describePriorVerdicts = (
  attempts: ReadonlyArray<ReviewAttempt>,
): string | undefined => {
  const spent = attempts.filter((attempt) => !attempt.active);
  return spent.length === 0
    ? undefined
    : spent
        .map(
          ({ round, verdict, headSha, reviewThreadId }) =>
            `round ${round} ${verdict ?? "no verdict recorded"} at ${headSha} (thread ${reviewThreadId})`,
        )
        .join("; ");
};

/** Why the target is no longer the review that was handed over, or undefined when it still is. */
export function transferMismatch(
  transfer: ReviewTransfer,
  target: ReviewTarget,
): string | undefined {
  if (!isSameCheckout(transfer, target)) return "it names another checkout";
  if (transfer.anchorKind !== target.anchorKind || !isSameSlice(transfer, target))
    return `it names another ${transfer.anchorKind} than ${transfer.anchorPath}`;
  if (transfer.anchorSha !== target.anchorSha)
    return `the ${transfer.anchorKind} changed after the handover`;
  if (transfer.baseSha !== target.baseSha)
    return `the range starts at ${target.baseSha}, not at ${transfer.baseSha}`;
  if (transfer.headSha !== target.headSha)
    return `the checkout moved from ${transfer.headSha} to ${target.headSha} after the handover`;
  return undefined;
}

/** Until another round is spent, the review handed over is the one every later holder cites. */
export const priorReviewRefusal = (
  transfer: ReviewTransfer,
  priorReview: string | null | undefined,
  roundsUsed: number,
): string | undefined =>
  transfer.priorReview !== null &&
  roundsUsed === transfer.roundsUsed &&
  priorReview !== transfer.priorReview
    ? `\`priorReview\` must be the one handed over: ${transfer.priorReview}`
    : undefined;

/** Why another round may not start now, or undefined when the requested one is next. */
export function reviewRoundRefusal(input: {
  /** The handover the thread requests it under, unless the review is its own. */
  readonly transfer: ReviewTransfer | undefined;
  readonly target: ReviewTarget & {
    readonly round: number;
    readonly priorReview: string | undefined;
  };
  readonly history: ReviewHistory;
}): string | undefined {
  const { transfer, target, history } = input;
  const running = history.attempts.find((attempt) => attempt.active);
  if (running !== undefined)
    return `Round ${running.round} of this review is still running in thread ${running.reviewThreadId}. Read its result, or cancel it, before you start another.`;
  const used = countRoundsUsed(history);
  if (used >= MAX_REVIEW_ROUNDS)
    return history.transfers.length > 0
      ? "Both review rounds of this slice are used. Take the open findings to the user."
      : "Both review rounds of this finish line are used. Start the next review at round 1 with a new finish line.";
  // A thread's own review may follow a round the server never saw, such as a task written by hand.
  if (transfer === undefined ? target.round <= used : target.round !== used + 1)
    return `${used} of ${MAX_REVIEW_ROUNDS} rounds of this review are used, so request round ${used + 1}${used === 0 ? "" : " with `priorReview`"}.`;
  return transfer && priorReviewRefusal(transfer, target.priorReview, used);
}

const columns = (sql: SqlClient.SqlClient) => sql`
  transfer_id AS id, environment_id AS environmentId, project_id AS projectId,
  origin_thread_id AS originThreadId, from_thread_id AS fromThreadId, to_thread_id AS toThreadId,
  checkout, base_sha AS baseSha, head_sha AS headSha, anchor_kind AS anchorKind,
  anchor_path AS anchorPath, anchor_sha256 AS anchorSha, rounds_used AS roundsUsed,
  prior_review AS priorReview, state
`;

/** Every handover the thread made, received or is the origin of, oldest first. */
export const listReviewTransfers = Effect.fn("ReviewTransfer.list")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ReviewTransfer>`
    SELECT ${columns(sql)} FROM jeongu_review_transfers
    WHERE origin_thread_id = ${threadId} OR from_thread_id = ${threadId} OR to_thread_id = ${threadId}
    ORDER BY transfer_id
  `;
});

/** Records the handover and ends the ones it replaces, so a range has one holder at a time. */
export const recordReviewTransfer = Effect.fn("ReviewTransfer.record")(function* (
  input: Omit<ReviewTransfer, "id" | "state">,
  replaced: ReadonlyArray<number>,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const [recorded] = yield* sql.withTransaction(
    sql`
      UPDATE jeongu_review_transfers SET state = 'superseded', ended_at = ${now}
      WHERE state = 'active' AND (${sql.in("transfer_id", replaced)} OR (
        origin_thread_id = ${input.originThreadId}
        AND checkout = ${input.checkout} AND anchor_path = ${input.anchorPath}))
    `.pipe(
      Effect.andThen(sql<ReviewTransfer>`
        INSERT INTO jeongu_review_transfers (
          environment_id, project_id, origin_thread_id, from_thread_id, to_thread_id, checkout,
          base_sha, head_sha, anchor_kind, anchor_path, anchor_sha256, rounds_used, prior_review,
          state, created_at
        ) VALUES (
          ${input.environmentId}, ${input.projectId}, ${input.originThreadId},
          ${input.fromThreadId}, ${input.toThreadId}, ${input.checkout}, ${input.baseSha},
          ${input.headSha}, ${input.anchorKind}, ${input.anchorPath}, ${input.anchorSha},
          ${input.roundsUsed}, ${input.priorReview}, 'active', ${now}
        ) RETURNING ${columns(sql)}
      `),
    ),
  );
  return recorded!;
});

/** Ends what the thread handed to `toThreadId`. The review returns to its origin. */
export const revokeReviewTransfers = Effect.fn("ReviewTransfer.revoke")(function* (
  byThreadId: ThreadId,
  toThreadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* sql<ReviewTransfer>`
    UPDATE jeongu_review_transfers SET state = 'revoked', ended_at = ${now}
    WHERE state = 'active' AND to_thread_id = ${toThreadId}
      AND (from_thread_id = ${byThreadId} OR origin_thread_id = ${byThreadId})
    RETURNING ${columns(sql)}
  `;
});
