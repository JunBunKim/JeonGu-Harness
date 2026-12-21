import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { RolloverEpochRecord } from "../src/jeongu/ContextRolloverService.ts";

export const readLatestRolloverEpoch = Effect.fnUntraced(function* (threadId: string) {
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
});
