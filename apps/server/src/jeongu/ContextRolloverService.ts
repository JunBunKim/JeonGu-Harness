import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { verifyHandoffIntegrity, type HandoffIntegrityInput } from "./handoffIntegrity.ts";

const DRIVER_ROLLOVER_DEFAULTS: Readonly<Record<string, number>> = {
  claudeAgent: 300_000,
  codex: 180_000,
  antigravity: 200_000,
};
const DEFAULT_ROLLOVER_THRESHOLD = 200_000;
const MODEL_WINDOW_CAP_RATIO = 0.75;

const isPositiveFinite = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export function resolveRolloverThreshold(driver: string, modelContextWindow?: number): number {
  const base = DRIVER_ROLLOVER_DEFAULTS[driver] ?? DEFAULT_ROLLOVER_THRESHOLD;
  return isPositiveFinite(modelContextWindow)
    ? Math.min(base, Math.max(1, Math.floor(modelContextWindow * MODEL_WINDOW_CAP_RATIO)))
    : base;
}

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
  readonly integrity?: HandoffIntegrityInput | undefined;
}

export interface RolloverEpochRecord extends Omit<RecordRolloverEpochInput, "integrity"> {
  readonly epoch: number;
  readonly handoffVerified: boolean;
  readonly createdAt: string;
}

export const recordRolloverEpoch = Effect.fn("ContextRolloverService.recordRolloverEpoch")(
  function* (input: RecordRolloverEpochInput) {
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
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [nextRow] = yield* sql<{ readonly next_epoch: number }>`
          SELECT COALESCE(MAX(epoch), 0) + 1 AS next_epoch
          FROM jeongu_rollover_epochs WHERE thread_id = ${input.threadId}
        `;
        const epoch = nextRow?.next_epoch ?? 1;
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const verifiedFlag = handoffVerified ? 1 : 0;
        const { integrity: _, ...fields } = input;
        yield* sql`
          INSERT INTO jeongu_rollover_epochs (
            thread_id, epoch, provider_thread_id, previous_native_thread_id, new_native_thread_id,
            trigger_tokens, threshold_tokens, handoff_verified, created_at
          ) VALUES (
            ${fields.threadId}, ${epoch}, ${fields.providerThreadId}, ${fields.previousNativeThreadId},
            ${fields.newNativeThreadId}, ${fields.triggerTokens}, ${fields.thresholdTokens},
            ${verifiedFlag}, ${createdAt}
          )
        `;
        return { ...fields, epoch, handoffVerified, createdAt } satisfies RolloverEpochRecord;
      }),
    );
  },
);

export const latestRolloverEpoch = Effect.fn("ContextRolloverService.latestRolloverEpoch")(
  function* (threadId: string) {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<
      Omit<RolloverEpochRecord, "handoffVerified"> & { readonly handoffVerified: number }
    >`
      SELECT
        thread_id AS threadId, epoch, provider_thread_id AS providerThreadId,
        previous_native_thread_id AS previousNativeThreadId,
        new_native_thread_id AS newNativeThreadId, trigger_tokens AS triggerTokens,
        threshold_tokens AS thresholdTokens, handoff_verified AS handoffVerified,
        created_at AS createdAt
      FROM jeongu_rollover_epochs WHERE thread_id = ${threadId} ORDER BY epoch DESC LIMIT 1
    `;
    return row === undefined ? null : { ...row, handoffVerified: row.handoffVerified === 1 };
  },
);
