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
