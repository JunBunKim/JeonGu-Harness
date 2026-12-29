import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

interface JeonGuMigration {
  readonly id: number;
  readonly name: string;
  readonly apply: (sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError.SqlError>;
}

const enc = new TextEncoder();
export const workflowAgentMessageId = (key: string) =>
  Effect.promise(() =>
    crypto.subtle
      .digest("SHA-256", enc.encode(key))
      .then((b) => `workflow:${Buffer.from(b).toString("hex")}`),
  );

// Migration steps share the enclosing JeonGuMigrations.run span.
export const JEONGU_MIGRATIONS: ReadonlyArray<JeonGuMigration> = [
  {
    id: 1,
    name: "RolloverEpochs",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_rollover_epochs (
          thread_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          provider_thread_id TEXT NOT NULL,
          previous_native_thread_id TEXT,
          new_native_thread_id TEXT,
          trigger_tokens INTEGER NOT NULL,
          threshold_tokens INTEGER NOT NULL,
          handoff_verified INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (thread_id, epoch)
        )
      `;
      yield* sql`
        CREATE INDEX idx_jeongu_rollover_epochs_thread_created
        ON jeongu_rollover_epochs (thread_id, created_at DESC)
      `;
    }),
  },
  {
    id: 2,
    name: "SettlementHolds",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_settlement_holds (
          thread_id TEXT NOT NULL,
          hold_kind TEXT NOT NULL,
          hold_key TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          PRIMARY KEY (thread_id, hold_kind, hold_key)
        )
      `;
      yield* sql`
        CREATE INDEX idx_jeongu_settlement_holds_thread
        ON jeongu_settlement_holds (thread_id)
      `;
    }),
  },
  {
    id: 3,
    name: "OwnerTitleLocks",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_owner_title_locks (
          thread_id TEXT PRIMARY KEY,
          locked_title TEXT NOT NULL,
          locked_by TEXT NOT NULL,
          locked_at TEXT NOT NULL
        )
      `;
    }),
  },
  {
    id: 4,
    name: "WorkflowRolePolicies",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`CREATE TABLE jeongu_workflow_role_policies (thread_id TEXT PRIMARY KEY, policy_json TEXT NOT NULL, created_at TEXT NOT NULL)`;
    }),
  },
  {
    id: 5,
    name: "WorkflowStepAudit",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_workflow_step_audit (
          run_id TEXT NOT NULL,
          step_name TEXT NOT NULL,
          role TEXT NOT NULL,
          executed_model TEXT,
          executed_family TEXT,
          excluded_family TEXT,
          read_only INTEGER NOT NULL DEFAULT 0,
          thread_inherited INTEGER NOT NULL DEFAULT 0,
          structured_verdict_json TEXT,
          exit_code INTEGER,
          recorded_at TEXT NOT NULL,
          PRIMARY KEY (run_id, step_name)
        )
      `;
    }),
  },
  {
    id: 6,
    name: "WorkflowStepThreads",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`ALTER TABLE jeongu_rollover_epochs ADD COLUMN thread_run_id TEXT`;
      yield* sql`CREATE TABLE jeongu_workflow_step_threads (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, step_name TEXT NOT NULL, attempt INTEGER NOT NULL, thread_id TEXT NOT NULL, environment_id TEXT, turn_id TEXT, started_at TEXT NOT NULL, ended_at TEXT)`;
      yield* sql`CREATE INDEX idx_jeongu_workflow_step_threads_run ON jeongu_workflow_step_threads (run_id, step_name, seq)`;
      yield* sql`CREATE INDEX idx_jeongu_workflow_step_threads_thread ON jeongu_workflow_step_threads (thread_id, started_at)`;
      const has = (t: string) =>
        Effect.map(
          sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${t}`,
          (r) => r.length > 0,
        );
      if (yield* has("workflow_steps")) {
        const hasPr = yield* has("orchestration_v2_projection_runs");
        if (hasPr) {
          const wfRuns = yield* sql<{
            r: string;
            t: string;
            a: string;
            b: string | null;
            m: string;
          }>`SELECT run_id AS r, thread_id AS t, requested_at AS a, completed_at AS b, json_extract(payload_json, '$.userMessageId') AS m FROM orchestration_v2_projection_runs WHERE json_valid(payload_json) AND json_extract(payload_json, '$.userMessageId') LIKE 'workflow:%' ORDER BY ordinal ASC`;
          if (wfRuns.length > 0) {
            const [byMsg, seen] = [new Map(wfRuns.map((x) => [x.m, x])), new Set<string>()];
            const steps = yield* sql<{
              r: string;
              n: string;
              a: number;
            }>`SELECT run_id AS r, name AS n, attempts AS a FROM workflow_steps WHERE environment_id IS NULL AND (kind = 'agent' OR thread_id IS NOT NULL)`;
            for (const s of steps)
              for (let i = 0; i <= Math.max(0, s.a); i++)
                for (const suf of [`${i}`, `${i}/correct/0`, `${i}/correct/1`]) {
                  const pr = byMsg.get(yield* workflowAgentMessageId(`${s.r}/${s.n}/${suf}`));
                  const k = pr ? `${s.r}\0${s.n}\0${pr.r}` : "";
                  if (!pr || seen.has(k)) continue;
                  seen.add(k);
                  yield* sql`INSERT INTO jeongu_workflow_step_threads (run_id, step_name, attempt, thread_id, environment_id, turn_id, started_at, ended_at) VALUES (${s.r}, ${s.n}, ${i + 1}, ${pr.t}, NULL, ${pr.r}, ${pr.a}, ${pr.b})`;
                }
          }
        }
        const pr = hasPr
          ? sql`OR (s.turn_id IS NOT NULL AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs pr WHERE pr.run_id = s.turn_id AND pr.thread_id = s.thread_id AND strftime('%Y-%m-%dT%H:%M:%fZ', pr.requested_at) >= strftime('%Y-%m-%dT%H:%M:%fZ', s.started_at)))`
          : sql``;
        yield* sql`INSERT INTO jeongu_workflow_step_threads (run_id, step_name, attempt, thread_id, environment_id, turn_id, started_at, ended_at) SELECT s.run_id, s.name, s.attempts, s.thread_id, s.environment_id, s.turn_id, s.started_at, s.ended_at FROM workflow_steps s WHERE s.thread_id IS NOT NULL AND (s.attempts <= 1 OR s.status = 'completed' ${pr}) AND NOT EXISTS (SELECT 1 FROM jeongu_workflow_step_threads st WHERE st.run_id = s.run_id AND st.step_name = s.name AND (st.turn_id = s.turn_id OR (st.turn_id IS NULL AND s.turn_id IS NULL)))`;
      }
    }),
  },
  {
    id: 7,
    name: "WorkflowStepAuditCoverage",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`ALTER TABLE jeongu_workflow_step_audit ADD COLUMN executed_driver TEXT`;
      yield* sql`ALTER TABLE jeongu_workflow_step_audit ADD COLUMN enforcement_tier TEXT`;
      yield* sql`ALTER TABLE jeongu_workflow_step_audit ADD COLUMN checked_revision_hash TEXT`;
      yield* sql`ALTER TABLE jeongu_workflow_step_audit ADD COLUMN mutated_during_check INTEGER NOT NULL DEFAULT 0`;
    }),
  },
  {
    id: 8,
    name: "MarkScheduledTaskThreads",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table'
          AND name IN ('orchestration_events', 'orchestration_v2_projection_threads')
      `;
      if (tables.length < 2) return;
      const made = sql`
        SELECT stream_id FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND event_type = 'thread.created'
          AND command_id >= 'scheduled-task:' AND command_id < 'scheduled-task;'
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.lineage.scheduledTask', json('true'))
        WHERE thread_id IN (${made}) AND json_type(payload_json, '$.lineage.scheduledTask') IS NULL
      `;
      // The source events too, so rebuilding projections cannot drop the mark.
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.lineage.scheduledTask', json('true'))
        WHERE aggregate_kind = 'thread' AND event_type LIKE 'thread.%' AND stream_id IN (${made})
          AND json_type(payload_json, '$.lineage') = 'object'
          AND json_type(payload_json, '$.lineage.scheduledTask') IS NULL
      `;
    }),
  },
  {
    id: 9,
    name: "ReviewTransfers",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_review_transfers (
          transfer_id INTEGER PRIMARY KEY AUTOINCREMENT,
          environment_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          origin_thread_id TEXT NOT NULL,
          from_thread_id TEXT NOT NULL,
          to_thread_id TEXT NOT NULL,
          checkout TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          anchor_kind TEXT NOT NULL,
          anchor_path TEXT NOT NULL,
          anchor_sha256 TEXT NOT NULL,
          rounds_used INTEGER NOT NULL,
          prior_review TEXT,
          state TEXT NOT NULL CHECK (state IN ('active', 'superseded', 'revoked')),
          created_at TEXT NOT NULL,
          ended_at TEXT
        )
      `;
      yield* sql`
        CREATE UNIQUE INDEX idx_jeongu_review_transfers_active
        ON jeongu_review_transfers (origin_thread_id, checkout, anchor_path) WHERE state = 'active'
      `;
      yield* sql`CREATE INDEX idx_jeongu_review_transfers_from ON jeongu_review_transfers (from_thread_id)`;
      yield* sql`CREATE INDEX idx_jeongu_review_transfers_to ON jeongu_review_transfers (to_thread_id)`;
    }),
  },
  {
    id: 10,
    name: "RepositoryCheckRoutes",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_check_routes (
          parent TEXT NOT NULL,
          request TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          peer TEXT,
          project TEXT,
          linked_at TEXT,
          task_id TEXT,
          active_peer TEXT UNIQUE,
          phase TEXT NOT NULL DEFAULT 'reserved',
          PRIMARY KEY (parent, request)
        )
      `;
    }),
  },
  {
    id: 11,
    name: "WorktreeRecoveries",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_worktree_recoveries (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          repository TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          branch TEXT NOT NULL,
          commit_sha TEXT NOT NULL,
          saved_at TEXT NOT NULL
        )
      `;
    }),
  },
  {
    id: 12,
    name: "SafetyFloorPolicy",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_safety_floor_policy (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          documents_work_folder TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `;
    }),
  },
  {
    id: 13,
    name: "DispatchPolicyState",
    apply: Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
      yield* sql`
        CREATE TABLE jeongu_dispatch_policy_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          latched_at TEXT NOT NULL
        )
      `;
    }),
  },
];

const JEONGU_MIGRATION_HEAD = Math.max(...JEONGU_MIGRATIONS.map((migration) => migration.id));
const manifestById = new Map<number, string>(
  JEONGU_MIGRATIONS.map((migration) => [migration.id, migration.name]),
);

export class JeonGuMigrationError extends Schema.TaggedError<JeonGuMigrationError>()(
  "JeonGuMigrationError",
  {
    migrationId: Schema.Number,
    recordedName: Schema.String,
    expectedName: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    if (this.expectedName === null) {
      return `Unsupported JeonGu migration ${this.migrationId}_${this.recordedName} (build head is ${JEONGU_MIGRATION_HEAD}).`;
    }
    return `JeonGu migration history diverges at ${this.migrationId}_${this.expectedName} (recorded: ${this.recordedName}).`;
  }
}

type JeonGuMigrationRow = {
  readonly id: number;
  readonly name: string;
};

const validateHistory = (
  recorded: ReadonlyArray<JeonGuMigrationRow>,
): JeonGuMigrationError | number => {
  for (const row of recorded) {
    if (!manifestById.has(row.id)) {
      return new JeonGuMigrationError({
        migrationId: row.id,
        recordedName: row.name,
        expectedName: null,
      });
    }
  }
  const latestRecordedId = recorded.at(-1)?.id ?? 0;
  const recordedById = new Map(recorded.map((row) => [row.id, row.name]));
  for (const migration of JEONGU_MIGRATIONS) {
    if (migration.id > latestRecordedId) continue;
    const actual = recordedById.get(migration.id);
    if (actual !== migration.name) {
      return new JeonGuMigrationError({
        migrationId: migration.id,
        recordedName: actual ?? "missing",
        expectedName: migration.name,
      });
    }
  }
  return latestRecordedId;
};

export const checkJeonGuMigrations = Effect.fn("JeonGuMigrations.check")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jeongu_migrations'
  `;
  const recorded =
    tables.length === 0
      ? []
      : yield* sql<JeonGuMigrationRow>`
          SELECT id, name FROM jeongu_migrations ORDER BY id
        `;
  const validated = validateHistory(recorded);
  if (typeof validated !== "number") return yield* validated;
  return { latest: validated, pending: validated < JEONGU_MIGRATION_HEAD };
});

export const hasPendingJeonGuMigrations = Effect.fn("JeonGuMigrations.hasPending")(function* () {
  return yield* checkJeonGuMigrations().pipe(
    Effect.map((state) => state.pending),
    Effect.catchTags({ JeonGuMigrationError: () => Effect.succeed(true) }),
  );
});

export const runJeonGuMigrations = Effect.fn("JeonGuMigrations.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { latest } = yield* checkJeonGuMigrations();
  const pending = JEONGU_MIGRATIONS.filter((migration) => migration.id > latest);
  if (pending.length === 0) {
    return [] as ReadonlyArray<readonly [id: number, name: string]>;
  }

  const applied: Array<readonly [id: number, name: string]> = [];
  for (const migration of pending) {
    const didApply = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS jeongu_migrations (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          )
        `;
        const existing = yield* sql<{ readonly name: string }>`
          SELECT name FROM jeongu_migrations WHERE id = ${migration.id}
        `;
        const recordedRow = existing[0];
        if (recordedRow !== undefined) {
          if (recordedRow.name !== migration.name) {
            return yield* new JeonGuMigrationError({
              migrationId: migration.id,
              recordedName: recordedRow.name,
              expectedName: migration.name,
            });
          }
          return false;
        }
        yield* migration.apply(sql);
        const appliedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO jeongu_migrations (id, name, applied_at)
          VALUES (${migration.id}, ${migration.name}, ${appliedAt})
        `;
        return true;
      }),
    );
    if (didApply) {
      applied.push([migration.id, migration.name] as const);
    }
  }
  return applied as ReadonlyArray<readonly [id: number, name: string]>;
});
