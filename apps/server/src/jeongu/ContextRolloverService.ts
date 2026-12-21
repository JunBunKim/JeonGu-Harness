import { resolveRolloverThreshold } from "@t3tools/contracts";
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
