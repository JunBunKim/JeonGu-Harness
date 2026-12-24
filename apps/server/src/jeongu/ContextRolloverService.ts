import { resolveRolloverThreshold } from "@t3tools/contracts/contextRollover";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { verifyHandoffIntegrity, type HandoffIntegrityInput } from "./handoffIntegrity.ts";

export { resolveRolloverThreshold };

const isPositiveFinite = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export interface TurnBoundaryRolloverInput {
  readonly enabled: boolean;
  readonly driver: string;
  readonly usedTokens: number | undefined;
  readonly modelContextWindow?: number | undefined;
  readonly hasPendingWork?: boolean | undefined;
}

export function evaluateTurnBoundaryRollover(input: TurnBoundaryRolloverInput) {
  const thresholdTokens = resolveRolloverThreshold(input.driver, input.modelContextWindow);
  const triggerTokens = isPositiveFinite(input.usedTokens) ? Math.floor(input.usedTokens) : 0;
  return {
    shouldRollover:
      input.enabled === true && input.hasPendingWork !== true && triggerTokens >= thresholdTokens,
    triggerTokens,
    thresholdTokens,
  };
}

export class RolloverIntegrityError extends Schema.TaggedError<RolloverIntegrityError>()(
  "RolloverIntegrityError",
  {
    threadId: Schema.String,
    violations: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals([
          "workspace_mismatch",
          "permission_escalation",
          "sender_recipient_collision",
        ]),
        message: Schema.String,
      }),
    ),
  },
) {
  override get message(): string {
    return `Rollover handoff integrity failed for thread ${this.threadId}: ${this.violations.map((v) => v.message).join("; ")}`;
  }
}

export interface RecordRolloverEpochInput {
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly previousNativeThreadId: string | null;
  readonly newNativeThreadId: string | null;
  readonly triggerTokens: number;
  readonly thresholdTokens: number;
  readonly threadRunId?: string | null | undefined;
  readonly integrity?: HandoffIntegrityInput | undefined;
}

export interface RolloverEpochRecord extends Omit<
  RecordRolloverEpochInput,
  "integrity" | "threadRunId"
> {
  readonly epoch: number;
  readonly handoffVerified: boolean;
  readonly createdAt: string;
}

interface RolloverHistoryGap {
  readonly threadId: string;
  readonly threadRunId: string | null;
  readonly triggerTokens: number;
  readonly thresholdTokens: number;
  readonly occurredAt: string;
}

const encodeThreadIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const findRolloverHistoryGaps = Effect.fn("ContextRolloverService.findRolloverHistoryGaps")(
  function* (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) {
    if (threadIds.length === 0) return [];
    const [schema] = yield* sql<{ hasItems: number; hasEpochs: number; hasRunId: number }>`
      SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table'
        AND name = 'orchestration_v2_projection_turn_items') AS hasItems,
        COUNT(*) > 0 AS hasEpochs, COUNT(*) FILTER (WHERE name = 'thread_run_id') > 0 AS hasRunId
      FROM pragma_table_info('jeongu_rollover_epochs')
    `;
    if (!schema?.hasItems) return [];
    const ids = yield* encodeThreadIds(threadIds);
    const handoffs = sql`
      SELECT ti.rowid AS itemId, ti.thread_id AS threadId, ti.run_id AS threadRunId,
        json_extract(ti.payload_json, '$.rollover.triggerTokens') AS triggerTokens,
        json_extract(ti.payload_json, '$.rollover.thresholdTokens') AS thresholdTokens,
        COALESCE(json_extract(ti.payload_json, '$.startedAt'), ti.updated_at) AS occurredAt
      FROM orchestration_v2_projection_turn_items ti
      WHERE ti.thread_id IN (SELECT value FROM json_each(${ids}))
        AND ti.type = 'handoff' AND ti.status = 'completed' AND json_valid(ti.payload_json)
        AND triggerTokens IS NOT NULL AND thresholdTokens IS NOT NULL
    `;
    if (!schema.hasEpochs) {
      return yield* sql<RolloverHistoryGap>`
        SELECT threadId, threadRunId, triggerTokens, thresholdTokens, occurredAt FROM (${handoffs})
      `;
    }
    // Separate the joins so SQLite can index exact matches by turn on long threads.
    const rows = yield* sql<RolloverHistoryGap & { itemId: number; epochId: number | null }>`
      WITH handoffs AS MATERIALIZED (${handoffs}), epochs AS MATERIALIZED (
        SELECT rowid AS epochId, thread_id, trigger_tokens, threshold_tokens, created_at,
          ${schema.hasRunId ? sql`thread_run_id` : sql`NULL`} AS turnId
        FROM jeongu_rollover_epochs WHERE thread_id IN (SELECT value FROM json_each(${ids}))
      ), matches AS (
        SELECT e.epochId, h.itemId, 1 AS exact, 0 AS distance
        FROM epochs e JOIN handoffs h ON e.thread_id = h.threadId AND e.turnId = h.threadRunId
        WHERE e.turnId IS NOT NULL
        UNION ALL
        SELECT e.epochId, h.itemId, 0, ABS(julianday(h.occurredAt) - julianday(e.created_at)) AS distance
        FROM epochs e JOIN handoffs h ON e.thread_id = h.threadId
          AND e.trigger_tokens = h.triggerTokens AND e.threshold_tokens = h.thresholdTokens
        WHERE e.turnId IS NULL AND distance * 86400 <= 5
      )
      SELECT h.*, m.epochId FROM handoffs h LEFT JOIN matches m ON h.itemId = m.itemId
      ORDER BY m.exact DESC, h.threadRunId IS NULL, m.distance, h.itemId, m.epochId
    `;
    const handoffById = new Map<number, RolloverHistoryGap>();
    const choices = new Map<number, number[]>();
    for (const { itemId, epochId, ...handoff } of rows) {
      handoffById.set(itemId, handoff);
      if (epochId === null) continue;
      const items = choices.get(epochId);
      if (items) items.push(itemId);
      else choices.set(epochId, [itemId]);
    }

    // Exact epochs go first. Overlapping legacy windows may require moving a previous
    // match to its next nearest handoff so that neither epoch masks a second item.
    const matched = new Map<number, number[]>();
    const assign = (items: number[], seen: Set<number>): boolean => {
      for (const id of items) {
        if (seen.has(id)) continue;
        seen.add(id);
        const previous = matched.get(id);
        if (!previous || assign(previous, seen)) {
          matched.set(id, items);
          return true;
        }
      }
      return false;
    };
    for (const items of choices.values()) assign(items, new Set());
    for (const id of matched.keys()) handoffById.delete(id);
    return [...handoffById.values()];
  },
);

class RolloverConflictError extends Schema.TaggedError<RolloverConflictError>()(
  "RolloverConflictError",
  { threadId: Schema.String, threadRunId: Schema.String },
) {}

export const recordRolloverEpochInTransaction = Effect.fn("ContextRolloverService.recordEpoch")(
  function* (sql: SqlClient.SqlClient, input: RecordRolloverEpochInput) {
    const handoffVerified = input.integrity !== undefined;
    if (input.integrity !== undefined) {
      const check = verifyHandoffIntegrity(input.integrity);
      if (!check.ok) {
        return yield* new RolloverIntegrityError({
          threadId: input.threadId,
          violations: check.violations,
        });
      }
    }
    const { integrity: _, threadRunId, ...fields } = input;
    if (threadRunId != null) {
      const rows = yield* sql<
        Omit<RolloverEpochRecord, "handoffVerified"> & { handoffVerified: number }
      >`
        SELECT thread_id AS threadId, epoch, provider_thread_id AS providerThreadId,
          previous_native_thread_id AS previousNativeThreadId, new_native_thread_id AS newNativeThreadId,
          trigger_tokens AS triggerTokens, threshold_tokens AS thresholdTokens,
          handoff_verified AS handoffVerified, created_at AS createdAt
        FROM jeongu_rollover_epochs
        WHERE thread_id = ${input.threadId} AND thread_run_id = ${threadRunId} ORDER BY epoch
      `;
      for (const row of rows) {
        if (
          row.previousNativeThreadId !== input.previousNativeThreadId ||
          row.newNativeThreadId !== input.newNativeThreadId
        ) {
          return yield* new RolloverConflictError({ threadId: input.threadId, threadRunId });
        }
      }
      const [existing] = rows;
      if (existing) return { ...existing, handoffVerified: existing.handoffVerified === 1 };
    }
    const [nextRow] = yield* sql<{ readonly next_epoch: number }>`
          SELECT COALESCE(MAX(epoch), 0) + 1 AS next_epoch
          FROM jeongu_rollover_epochs WHERE thread_id = ${input.threadId}
        `;
    const epoch = nextRow?.next_epoch ?? 1;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const verifiedFlag = handoffVerified ? 1 : 0;
    yield* sql`
          INSERT INTO jeongu_rollover_epochs (
            thread_id, epoch, provider_thread_id, previous_native_thread_id, new_native_thread_id,
            trigger_tokens, threshold_tokens, handoff_verified, created_at, thread_run_id
          ) VALUES (
            ${fields.threadId}, ${epoch}, ${fields.providerThreadId}, ${fields.previousNativeThreadId},
            ${fields.newNativeThreadId}, ${fields.triggerTokens}, ${fields.thresholdTokens},
            ${verifiedFlag}, ${createdAt}, ${threadRunId ?? null}
          )
        `;
    return { ...fields, epoch, handoffVerified, createdAt } satisfies RolloverEpochRecord;
  },
);
