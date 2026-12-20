import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { SHOWN_THREADS_CTE_SQL } from "../orchestration-v2/ProjectionMaintenance.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { normalizeSettlementHoldIso, sweepOrphanedProposalCardHolds } from "./settlementHolds.ts";

export const RETENTION_AGE = Duration.days(7);
export const RETENTION_MIN_OUTPUT_LENGTH = 4096;
export const RETENTION_BATCH_SIZE = 50;
export const RETENTION_SWEEP_INTERVAL = Duration.hours(6);
export const PRUNED_TOOL_OUTPUT_PLACEHOLDER = "[pruned raw tool output >7d]";

const INITIAL_SWEEP_DELAY = Duration.minutes(1);

export interface SqliteRetentionCompactionResult {
  readonly compactedItemCount: number;
  readonly batchCount: number;
  readonly cutoffIso: string;
  readonly nowIso: string;
}

export interface SqliteRetentionInspectionResult {
  readonly candidateThreadCount: number;
  readonly candidateItemCount: number;
  readonly estimatedReclaimableBytes: number;
  readonly cutoffIso: string;
  readonly nowIso: string;
  readonly hasSettlementHoldsTable: boolean;
}

export interface SqliteRetentionCompactOptions {
  readonly now?: DateTime.Utc | undefined;
  readonly batchSize?: number | undefined;
  readonly shouldContinue?: Effect.Effect<boolean> | undefined;
  readonly betweenBatches?: ((elapsedMs: number) => Effect.Effect<void>) | undefined;
}

export const dutyCyclePauseMs = (elapsedMs: number): number =>
  elapsedMs > 0 ? Math.ceil(elapsedMs * 9) : 0;

const retentionBounds = (now: DateTime.Utc) => ({
  normalizedNowIso: normalizeSettlementHoldIso(DateTime.formatIso(now)),
  cutoff7dIso: normalizeSettlementHoldIso(
    DateTime.formatIso(DateTime.subtractDuration(now, RETENTION_AGE)),
  ),
});

const buildMemberBlockedSql = (
  sql: SqlClient.SqlClient,
  cutoff7dIso: string,
  normalizedNowIso: string,
  includeSettlementHolds: boolean,
) => {
  const holdsGuard = includeSettlementHolds
    ? sql`OR EXISTS (
        SELECT 1 FROM jeongu_settlement_holds AS h
        WHERE h.thread_id = m.thread_id AND (h.expires_at IS NULL OR h.expires_at > ${normalizedNowIso})
      )`
    : sql``;
  return sql`
    (m.deleted_at IS NULL AND NOT (
      json_valid(m.payload_json)
      AND json_extract(m.payload_json, '$.settledOverride') = 'settled'
      AND typeof(json_extract(m.payload_json, '$.settledAt')) = 'text'
      AND json_extract(m.payload_json, '$.settledAt') > ''
      AND json_extract(m.payload_json, '$.settledAt') < ${cutoff7dIso}
    ))
    OR (m.deleted_at IS NOT NULL AND m.thread_id IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL))
    ${holdsGuard}
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox AS o
      WHERE o.thread_id = m.thread_id AND o.status IN ('pending', 'running')
    )
  `;
};

const buildEligibleThreadsCteSql = (
  sql: SqlClient.SqlClient,
  cutoff7dIso: string,
  normalizedNowIso: string,
  includeSettlementHolds: boolean,
) => {
  const memberBlocked = buildMemberBlockedSql(
    sql,
    cutoff7dIso,
    normalizedNowIso,
    includeSettlementHolds,
  );
  // Matches migration 089's root_thread_idx expression exactly and splits root/parent PK lookups so
  // SQLite uses indexed SEARCHes instead of scanning orchestration_v2_projection_threads per item.
  return sql`
    eligible_threads(thread_id) AS (
      SELECT t.thread_id
      FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL AND json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
        AND typeof(json_extract(t.payload_json, '$.settledAt')) = 'text'
        AND json_extract(t.payload_json, '$.settledAt') > ''
        AND json_extract(t.payload_json, '$.settledAt') < ${cutoff7dIso}
        AND json_extract(t.payload_json, '$.lineage.rootThreadId') IS NOT NULL
        AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS r WHERE r.thread_id = json_extract(t.payload_json, '$.lineage.rootThreadId'))
        AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS p WHERE p.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId'))
        AND t.thread_id NOT IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS m
          WHERE (CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.lineage.rootThreadId') END)
              = json_extract(t.payload_json, '$.lineage.rootThreadId')
            AND (${memberBlocked})
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS m
          WHERE m.thread_id IN (
              json_extract(t.payload_json, '$.lineage.rootThreadId'),
              json_extract(t.payload_json, '$.lineage.parentThreadId')
            )
            AND (${memberBlocked})
        )
    )
  `;
};

const buildEligibleItemSelectSql = (sql: SqlClient.SqlClient) => sql`
  FROM eligible_threads AS et
  CROSS JOIN orchestration_v2_projection_turn_items AS item
  WHERE item.thread_id = et.thread_id
    AND item.type IN ('command_execution', 'dynamic_tool')
    AND length(item.payload_json) > ${RETENTION_MIN_OUTPUT_LENGTH}
    AND json_valid(item.payload_json)
    AND length(json_extract(item.payload_json, '$.output')) > ${RETENTION_MIN_OUTPUT_LENGTH}
`;

export const inspectSettledSubagentToolOutputs = Effect.fn(
  "SqliteRetention.inspectSettledSubagentToolOutputs",
)(function* (options?: { readonly now?: DateTime.Utc | undefined }) {
  const sql = yield* SqlClient.SqlClient;
  const { normalizedNowIso, cutoff7dIso } = retentionBounds(options?.now ?? (yield* DateTime.now));
  const placeholderBytes = Buffer.byteLength(PRUNED_TOOL_OUTPUT_PLACEHOLDER, "utf8");
  return yield* NodeSqliteClient.readOnly(
    Effect.gen(function* () {
      const holdsTable = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jeongu_settlement_holds'
      `;
      const hasSettlementHoldsTable = holdsTable.length > 0;
      const eligibleThreadsCte = buildEligibleThreadsCteSql(
        sql,
        cutoff7dIso,
        normalizedNowIso,
        hasSettlementHoldsTable,
      );
      const eligibleItemFrom = buildEligibleItemSelectSql(sql);
      const [row] = yield* sql<{
        readonly candidate_thread_count: number;
        readonly candidate_item_count: number;
        readonly estimated_reclaimable_bytes: number;
      }>`
        WITH RECURSIVE ${sql.literal(SHOWN_THREADS_CTE_SQL)},
        ${eligibleThreadsCte}
        SELECT
          COUNT(DISTINCT item.thread_id) AS candidate_thread_count,
          COUNT(*) AS candidate_item_count,
          COALESCE(SUM(MAX(0, length(CAST(json_extract(item.payload_json, '$.output') AS BLOB)) - ${placeholderBytes})), 0)
            AS estimated_reclaimable_bytes
        ${eligibleItemFrom}
      `;
      return {
        candidateThreadCount: Number(row?.candidate_thread_count ?? 0),
        candidateItemCount: Number(row?.candidate_item_count ?? 0),
        estimatedReclaimableBytes: Number(row?.estimated_reclaimable_bytes ?? 0),
        cutoffIso: cutoff7dIso,
        nowIso: normalizedNowIso,
        hasSettlementHoldsTable,
      } satisfies SqliteRetentionInspectionResult;
    }),
  );
});

export const explainCompactionQueryPlan = Effect.fn("SqliteRetention.explainCompactionQueryPlan")(
  function* (options?: { readonly now?: DateTime.Utc | undefined }) {
    const sql = yield* SqlClient.SqlClient;
    const { normalizedNowIso, cutoff7dIso } = retentionBounds(
      options?.now ?? (yield* DateTime.now),
    );
    const eligibleThreadsCte = buildEligibleThreadsCteSql(sql, cutoff7dIso, normalizedNowIso, true);
    const eligibleItemFrom = buildEligibleItemSelectSql(sql);
    const rows = yield* sql<{ readonly detail: string }>`
    EXPLAIN QUERY PLAN
    WITH RECURSIVE ${sql.literal(SHOWN_THREADS_CTE_SQL)},
    ${eligibleThreadsCte}
    UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.output', ${PRUNED_TOOL_OUTPUT_PLACEHOLDER})
    WHERE rowid IN (
      SELECT item.rowid
      ${eligibleItemFrom}
      LIMIT ${RETENTION_BATCH_SIZE}
    )
    RETURNING turn_item_id
  `;
    return rows.map((row) => row.detail);
  },
);

export const compactSettledSubagentToolOutputs = Effect.fn(
  "SqliteRetention.compactSettledSubagentToolOutputs",
)(function* (options?: SqliteRetentionCompactOptions) {
  const sql = yield* SqlClient.SqlClient;
  const batchSize = Math.max(1, options?.batchSize ?? RETENTION_BATCH_SIZE);
  const { normalizedNowIso, cutoff7dIso } = retentionBounds(options?.now ?? (yield* DateTime.now));
  const eligibleThreadsCte = buildEligibleThreadsCteSql(sql, cutoff7dIso, normalizedNowIso, true);
  const eligibleItemFrom = buildEligibleItemSelectSql(sql);
  // Maintain <= 10% duty cycle by pausing at least 9x each batch's elapsed time.
  const betweenBatches =
    options?.betweenBatches ??
    ((elapsedMs: number) => {
      const pauseMs = dutyCyclePauseMs(elapsedMs);
      return pauseMs > 0 ? Effect.sleep(Duration.millis(pauseMs)) : Effect.yieldNow;
    });
  let compactedItemCount = 0;
  let batchCount = 0;
  for (;;) {
    if (options?.shouldContinue !== undefined && !(yield* options.shouldContinue)) break;
    const startedAt = yield* Clock.monotonicTimeNanos;
    const rows = yield* sql<{ readonly turn_item_id: string }>`
      WITH RECURSIVE ${sql.literal(SHOWN_THREADS_CTE_SQL)},
      ${eligibleThreadsCte}
      UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.output', ${PRUNED_TOOL_OUTPUT_PLACEHOLDER})
      WHERE rowid IN (
        SELECT item.rowid
        ${eligibleItemFrom}
        LIMIT ${batchSize}
      )
      RETURNING turn_item_id
    `;
    const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000;
    if (rows.length === 0) break;
    compactedItemCount += rows.length;
    batchCount += 1;
    if (rows.length < batchSize) break;
    yield* betweenBatches(elapsedMs);
  }
  return {
    compactedItemCount,
    batchCount,
    cutoffIso: cutoff7dIso,
    nowIso: normalizedNowIso,
  } satisfies SqliteRetentionCompactionResult;
});

export const runSqliteRetentionSweepIfEnabled = Effect.fn("SqliteRetention.runSweepIfEnabled")(
  function* (options?: SqliteRetentionCompactOptions) {
    const settings = yield* ServerSettings.ServerSettingsService;
    if (!(yield* settings.getSettings).sqliteRetentionEnabled) return null;
    yield* sweepOrphanedProposalCardHolds();
    const isEnabled = settings.getSettings.pipe(
      Effect.map((s) => s.sqliteRetentionEnabled),
      Effect.orElseSucceed(() => false),
    );
    const shouldContinue =
      options?.shouldContinue === undefined
        ? isEnabled
        : Effect.flatMap(isEnabled, (ok) => (ok ? options.shouldContinue! : Effect.succeed(false)));
    return yield* compactSettledSubagentToolOutputs({ ...options, shouldContinue });
  },
);

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const sweep = runSqliteRetentionSweepIfEnabled().pipe(
      Effect.tap((r) =>
        r && r.compactedItemCount > 0
          ? Effect.logInfo("Compacted settled subagent outputs", r)
          : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to compact settled subagent outputs", { cause }),
      ),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(ServerSettings.ServerSettingsService, settings),
    );
    yield* forkParked(
      Effect.sleep(INITIAL_SWEEP_DELAY).pipe(
        Effect.andThen(sweep.pipe(Effect.repeat(Schedule.spaced(RETENTION_SWEEP_INTERVAL)))),
      ),
    );
  }),
);
