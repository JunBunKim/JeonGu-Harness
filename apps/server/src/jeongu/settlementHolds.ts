import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export const SETTLEMENT_HOLD_KINDS = [
  "proposal_card",
  "proposed_plan",
  "timer",
  "claim",
  "owner_left_choice",
] as const;

export type SettlementHoldKind = (typeof SETTLEMENT_HOLD_KINDS)[number];

export const READ_SETTLE_DELAY_MS = 60 * 60 * 1_000;

export interface SettlementHoldRecord {
  readonly threadId: ThreadId;
  readonly holdKind: SettlementHoldKind;
  readonly holdKey: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export type ReleaseSettlementHoldInput = Pick<
  SettlementHoldRecord,
  "threadId" | "holdKind" | "holdKey"
>;

export interface UpsertSettlementHoldInput extends ReleaseSettlementHoldInput {
  readonly reason: string;
  readonly createdAt?: string;
  readonly expiresAt?: string | null;
}

export interface JeonGuSettlementDecisionInput {
  readonly activeHolds: ReadonlyArray<Pick<SettlementHoldRecord, "holdKind">>;
  readonly handedOffAtMs: number | null;
  readonly lastVisitedAtMs: number | null;
  readonly latestRunCompletedAtMs: number | null;
  readonly nowMs: number;
}

export type JeonGuSettlementDecision =
  | {
      readonly settle: false;
      readonly reason: "active_holds";
      readonly holdKinds: ReadonlyArray<SettlementHoldKind>;
    }
  | { readonly settle: true; readonly reason: "handed_off"; readonly settledAtMs: number }
  | { readonly settle: true; readonly reason: "read_plus_1h"; readonly settledAtMs: number }
  | { readonly settle: false; readonly reason: "not_due" };

interface SettlementHoldDbRow {
  readonly thread_id: string;
  readonly hold_kind: SettlementHoldKind;
  readonly hold_key: string;
  readonly reason: string;
  readonly created_at: string;
  readonly expires_at: string | null;
}

export const normalizeSettlementHoldIso = (iso: string): string => {
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : iso;
};

export const upsertSettlementHold = Effect.fn("SettlementHolds.upsert")(function* (
  input: UpsertSettlementHoldInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const createdAt =
    input.createdAt === undefined
      ? DateTime.formatIso(yield* DateTime.now)
      : normalizeSettlementHoldIso(input.createdAt);
  const expiresAt = input.expiresAt == null ? null : normalizeSettlementHoldIso(input.expiresAt);
  yield* sql`
    INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at)
    VALUES (${input.threadId}, ${input.holdKind}, ${input.holdKey}, ${input.reason}, ${createdAt}, ${expiresAt})
    ON CONFLICT(thread_id, hold_kind, hold_key) DO UPDATE SET
      reason = excluded.reason, created_at = excluded.created_at, expires_at = excluded.expires_at
  `;
});

export const releaseSettlementHold = Effect.fn("SettlementHolds.release")(function* (
  input: ReleaseSettlementHoldInput,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    DELETE FROM jeongu_settlement_holds
    WHERE thread_id = ${input.threadId} AND hold_kind = ${input.holdKind} AND hold_key = ${input.holdKey}
  `;
});

export const sweepOrphanedProposalCardHolds = Effect.fn(
  "SettlementHolds.sweepOrphanedProposalCards",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly hold_key: string }>`
    DELETE FROM jeongu_settlement_holds WHERE hold_kind = 'proposal_card' AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads AS t
      WHERE t.thread_id = jeongu_settlement_holds.thread_id
        AND (t.deleted_at IS NOT NULL OR (json_valid(t.payload_json) AND json_extract(t.payload_json, '$.settledOverride') = 'settled'))
    ) RETURNING hold_key
  `;
  return rows.length;
});

export const listActiveSettlementHolds = Effect.fn("SettlementHolds.listActive")(function* (
  threadId: ThreadId,
  nowIso: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const normalizedNow = normalizeSettlementHoldIso(nowIso);
  // Nothing can answer an old bot team card, so its hold keeps no chat open. The card saved in the
  // chat has the hold's key; a title could be an ordinary card's too.
  const rows = yield* sql<SettlementHoldDbRow>`
    SELECT thread_id, hold_kind, hold_key, reason, created_at, expires_at
    FROM jeongu_settlement_holds AS h
    WHERE thread_id = ${threadId} AND (expires_at IS NULL OR expires_at > ${normalizedNow})
      AND NOT (hold_kind = 'proposal_card' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS card
        WHERE card.thread_id = h.thread_id AND card.type = 'system_notice'
          AND json_extract(card.payload_json, '$.teamSetupProposal.proposalId') = h.hold_key
      ))
    ORDER BY created_at ASC, hold_kind ASC, hold_key ASC
  `;
  return rows.map((row): SettlementHoldRecord => ({
    threadId: ThreadId.make(row.thread_id),
    holdKind: row.hold_kind,
    holdKey: row.hold_key,
    reason: row.reason,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }));
});

export function resolveJeonGuSettlementDecision(
  input: JeonGuSettlementDecisionInput,
): JeonGuSettlementDecision {
  if (input.activeHolds.length > 0) {
    return {
      settle: false,
      reason: "active_holds",
      holdKinds: Array.from(new Set(input.activeHolds.map((hold) => hold.holdKind))),
    };
  }
  if (
    input.handedOffAtMs !== null &&
    (input.latestRunCompletedAtMs === null || input.handedOffAtMs >= input.latestRunCompletedAtMs)
  ) {
    return { settle: true, reason: "handed_off", settledAtMs: input.handedOffAtMs };
  }
  if (
    input.lastVisitedAtMs !== null &&
    input.latestRunCompletedAtMs !== null &&
    input.lastVisitedAtMs >= input.latestRunCompletedAtMs &&
    input.nowMs - input.lastVisitedAtMs >= READ_SETTLE_DELAY_MS
  ) {
    return { settle: true, reason: "read_plus_1h", settledAtMs: input.lastVisitedAtMs };
  }
  return { settle: false, reason: "not_due" };
}
