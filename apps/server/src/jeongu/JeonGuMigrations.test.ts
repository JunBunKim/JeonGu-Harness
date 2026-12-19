import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";
import {
  JEONGU_MIGRATIONS,
  JeonGuMigrationError,
  hasPendingJeonGuMigrations,
  runJeonGuMigrations,
} from "./JeonGuMigrations.ts";

const expectedJeonGuManifest = JEONGU_MIGRATIONS.map(
  (migration) => [migration.id, migration.name] as const,
);

const jeonGuSchemaNames = (type: "table" | "index") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{
      readonly name: string;
    }>`SELECT name FROM sqlite_master WHERE type = ${type} AND (name LIKE 'jeongu_%' OR name LIKE 'idx_jeongu_%') ORDER BY name`).map(
      (row) => row.name,
    );
  });

describe("JeonGuMigrations", () => {
  it.effect("runs via runMigrations() without modifying effect_sql_migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingJeonGuMigrations());
      const executed = yield* runMigrations();
      assert.isFalse(yield* hasPendingJeonGuMigrations());

      assert.deepStrictEqual(executed, migrationManifest);
      const upstreamRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        upstreamRows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );

      const jeonGuRows = yield* sql<{
        readonly id: number;
        readonly name: string;
        readonly applied_at: string;
      }>`
        SELECT id, name, applied_at FROM jeongu_migrations ORDER BY id
      `;
      assert.deepStrictEqual(
        jeonGuRows.map((row) => [row.id, row.name] as const),
        expectedJeonGuManifest,
      );
      assert.isTrue(jeonGuRows.every((row) => row.applied_at.length > 0));

      assert.deepStrictEqual(yield* jeonGuSchemaNames("table"), [
        "jeongu_migrations",
        "jeongu_owner_title_locks",
        "jeongu_rollover_epochs",
        "jeongu_settlement_holds",
        "jeongu_workflow_role_policies",
        "jeongu_workflow_step_audit",
      ]);
      const indexes = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND name LIKE 'idx_jeongu_%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map((row) => [row.name, row.sql.replace(/\s+/g, " ").trim()]),
        [
          [
            "idx_jeongu_rollover_epochs_thread_created",
            "CREATE INDEX idx_jeongu_rollover_epochs_thread_created ON jeongu_rollover_epochs (thread_id, created_at DESC)",
          ],
          [
            "idx_jeongu_settlement_holds_thread",
            "CREATE INDEX idx_jeongu_settlement_holds_thread ON jeongu_settlement_holds (thread_id)",
          ],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("is idempotent on re-run, preserves inserted rows, and supports query_only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* runJeonGuMigrations(), expectedJeonGuManifest);

      yield* sql`INSERT INTO jeongu_rollover_epochs (thread_id, epoch, provider_thread_id, previous_native_thread_id, new_native_thread_id, trigger_tokens, threshold_tokens, created_at) VALUES ('thread-1', 1, 'prov-1', 'native-0', 'native-1', 280000, 250000, '2026-12-18T12:00:00.000Z')`;
      yield* sql`INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at) VALUES ('thread-1', 'child_task', 'task-1', 'waiting on child', '2026-12-18T12:00:00.000Z', NULL)`;
      yield* sql`INSERT INTO jeongu_owner_title_locks (thread_id, locked_title, locked_by, locked_at) VALUES ('thread-1', 'Pinned title', 'owner', '2026-12-18T12:00:00.000Z')`;
      yield* sql`INSERT INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES ('thread-1', '{"readOnly":true}', '2026-12-18T12:00:00.000Z')`;

      assert.deepStrictEqual(yield* runJeonGuMigrations(), []);
      const [epoch] = yield* sql<{
        readonly handoff_verified: number;
        readonly epoch: number;
      }>`SELECT epoch, handoff_verified FROM jeongu_rollover_epochs WHERE thread_id = 'thread-1'`;
      assert.deepStrictEqual(epoch, { epoch: 1, handoff_verified: 0 });
      const holds = yield* sql<{
        readonly hold_key: string;
      }>`SELECT hold_key FROM jeongu_settlement_holds WHERE thread_id = 'thread-1'`;
      assert.deepStrictEqual(holds, [{ hold_key: "task-1" }]);
      const locks = yield* sql<{
        readonly locked_title: string;
      }>`SELECT locked_title FROM jeongu_owner_title_locks WHERE thread_id = 'thread-1'`;
      assert.deepStrictEqual(locks, [{ locked_title: "Pinned title" }]);

      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runJeonGuMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses divergent history before mutating upstream migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const beforeHead = BUILD_MIGRATION_HEAD - 1;
      yield* runMigrations({ toMigrationInclusive: beforeHead });
      yield* sql`CREATE TABLE jeongu_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`;
      yield* sql`INSERT INTO jeongu_migrations (id, name, applied_at) VALUES (1, 'DivergentName', '2026-12-18T12:00:00.000Z')`;

      const checkErr = yield* Effect.flip(checkMigrations());
      assert.strictEqual(checkErr._tag, "MigrationError");
      const mapped = yield* Effect.flip(runMigrations());
      assert.strictEqual(mapped._tag, "MigrationError");
      assert.include(mapped.message, "1_RolloverEpochs");
      const [maxUpstream] = yield* sql<{ readonly max_id: number }>`
        SELECT MAX(migration_id) AS max_id FROM effect_sql_migrations
      `;
      assert.strictEqual(maxUpstream?.max_id, beforeHead);
      assert.deepStrictEqual(yield* jeonGuSchemaNames("table"), ["jeongu_migrations"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "refuses pre-existing incompatible table instead of recording migration as applied",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE jeongu_owner_title_locks (thread_id TEXT PRIMARY KEY)`;
        const err = yield* Effect.flip(runJeonGuMigrations());
        assert.strictEqual(err._tag, "SqlError");
        const rows = yield* sql<{ readonly id: number }>`
        SELECT id FROM jeongu_migrations WHERE id = 3
      `;
        assert.deepStrictEqual(rows, []);
        assert.isTrue(yield* hasPendingJeonGuMigrations());
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unknown migration ids above manifest head", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runJeonGuMigrations();
      const newerId = JEONGU_MIGRATIONS.length + 1;
      yield* sql`
        INSERT INTO jeongu_migrations (id, name, applied_at)
        VALUES (${newerId}, 'FutureJeonGuMigration', '2026-12-18T12:00:00.000Z')
      `;

      const failure = yield* Effect.flip(runJeonGuMigrations());
      assert.instanceOf(failure, JeonGuMigrationError);
      assert.strictEqual(failure.migrationId, newerId);
      assert.strictEqual(failure.recordedName, "FutureJeonGuMigration");
      assert.isNull(failure.expectedName);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("does not run during partial runMigrations({ toMigrationInclusive }) calls", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 54 });
      assert.deepStrictEqual(yield* jeonGuSchemaNames("table"), []);
      assert.deepStrictEqual(yield* jeonGuSchemaNames("index"), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
