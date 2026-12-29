import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RepositoryCheck } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeCheckRoutes } from "../peer/checkRoutes.ts";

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
  workflowAgentMessageId,
} from "./JeonGuMigrations.ts";
import { resolveReviewCheckProvenance, WorkflowStepAuditStore } from "./workflowStepAudit.ts";

const decodeCheck = Schema.decodeEffect(RepositoryCheck);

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
  it.effect(
    "remembers a check destination after a lost reply and never assigns its task twice",
    () =>
      Effect.gen(function* () {
        yield* runJeonGuMigrations();
        const parent = ThreadId.make("parent");
        const task = NodeId.make("node:check");
        const target = {
          environmentId: EnvironmentId.make("peer"),
          projectId: ProjectId.make("project"),
          linkedAt: "2026-12-23T10:00:00.000Z",
        };
        const check = yield* decodeCheck({
          kind: "references",
          symbol: "resolve",
          commit: "a".repeat(40),
        });
        const choose = (request: string, ready = true, done = false, repositoryCheck = check) =>
          makeCheckRoutes.pipe(
            Effect.flatMap((routes) =>
              routes.choose(
                parent,
                request,
                { repositoryCheck },
                Effect.succeed(ready ? target : null),
                (owner, id) => Effect.succeed(done && owner === parent && id === task),
              ),
            ),
          );
        const routes = yield* makeCheckRoutes;
        assert.deepStrictEqual(yield* choose("lost"), { ...target, taskId: null });
        yield* routes.sending(parent, "lost");
        yield* routes.refuse(parent, "lost");
        assert.deepStrictEqual(yield* choose("lost", false), { ...target, taskId: null });
        yield* routes.sending(parent, "lost");
        yield* routes.refuse(parent, "lost", true);
        assert.isNull(yield* choose("busy"));
        yield* routes.attach(parent, "lost", task);
        yield* routes.attach(parent, "lost", task);
        yield* Effect.flip(routes.attach(parent, "lost", NodeId.make("node:another")));
        assert.deepStrictEqual(yield* choose("lost"), { ...target, taskId: task });
        yield* Effect.flip(choose("lost", true, false, { ...check, commit: "b".repeat(40) }));
        assert.isNull(yield* choose("waiting"));
        assert.deepStrictEqual(yield* choose("next", true, true), { ...target, taskId: null });
        yield* routes.sending(parent, "next");
        yield* routes.refuse(parent, "next", true);
        yield* Effect.flip(choose("next"));
        assert.isNull(yield* choose("busy"));
        assert.deepStrictEqual(yield* choose("free"), { ...target, taskId: null });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps pre-v7 critic evidence unknown after migrating a live audit table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jeongu_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`;
      for (const migration of JEONGU_MIGRATIONS.slice(0, 6)) {
        yield* migration.apply(sql);
        yield* sql`INSERT INTO jeongu_migrations VALUES (${migration.id}, ${migration.name}, 'then')`;
      }
      yield* sql`INSERT INTO jeongu_workflow_step_audit (run_id, step_name, role, read_only, thread_inherited, recorded_at)
                 VALUES ('run', 'critic', 'critic', 1, 1, 'then')`;
      yield* runJeonGuMigrations();
      const rows = yield* (yield* WorkflowStepAuditStore).listForRun("run");
      assert.deepInclude(rows[0]!, {
        executedDriver: null,
        checkedRevisionHash: null,
        mutatedDuringCheck: false,
      });
      const evidence = resolveReviewCheckProvenance(
        { stepName: "critic", label: "legacy", status: "pass", provenance: "cli" },
        rows,
        [],
        "displayed",
      );
      assert.deepInclude(evidence, { enforcementTier: "unknown", coverage: "unknown" });
      assert.isUndefined(evidence.freshThread);
    }).pipe(
      Effect.provide(
        WorkflowStepAuditStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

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
        "jeongu_check_routes",
        "jeongu_dispatch_policy_state",
        "jeongu_migrations",
        "jeongu_owner_title_locks",
        "jeongu_review_transfers",
        "jeongu_rollover_epochs",
        "jeongu_safety_floor_policy",
        "jeongu_settlement_holds",
        "jeongu_workflow_role_policies",
        "jeongu_workflow_step_audit",
        "jeongu_workflow_step_threads",
        "jeongu_worktree_recoveries",
      ]);
      const keys = yield* sql`
        SELECT m.name, m.tbl_name, i."unique", i.partial, x.cid >= 0, x.name,
               CASE x."desc" WHEN 1 THEN 'DESC' ELSE 'ASC' END, x.coll
        FROM sqlite_master m
        LEFT JOIN pragma_index_list(m.tbl_name) i ON i.name = m.name
        LEFT JOIN pragma_index_xinfo(m.name) x ON x."key" = 1
        WHERE m.type = 'index' AND m.name LIKE 'idx_jeongu_%'
        ORDER BY m.name, x.seqno
      `.values;
      const key = (table: string, suffix: string, col: string, order = "ASC") => {
        return [`idx_jeongu_${table}_${suffix}`, `jeongu_${table}`, 0, 0, 1, col, order, "BINARY"];
      };
      // One active handover per slice is what keeps a review with a single holder.
      const activeTransfer = (col: string) =>
        key("review_transfers", "active", col).with(2, 1).with(3, 1);
      assert.deepStrictEqual(keys, [
        activeTransfer("origin_thread_id"),
        activeTransfer("checkout"),
        activeTransfer("anchor_path"),
        key("review_transfers", "from", "from_thread_id"),
        key("review_transfers", "to", "to_thread_id"),
        key("rollover_epochs", "thread_created", "thread_id"),
        key("rollover_epochs", "thread_created", "created_at", "DESC"),
        key("settlement_holds", "thread", "thread_id"),
        key("workflow_step_threads", "run", "run_id"),
        key("workflow_step_threads", "run", "step_name"),
        key("workflow_step_threads", "run", "seq"),
        key("workflow_step_threads", "thread", "thread_id"),
        key("workflow_step_threads", "thread", "started_at"),
      ]);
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
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 110 });
      assert.deepStrictEqual(yield* jeonGuSchemaNames("table"), []);
      assert.deepStrictEqual(yield* jeonGuSchemaNames("index"), []);
      yield* sql`INSERT INTO workflow_steps (run_id, name, kind, status, attempts, thread_id, turn_id, started_at) VALUES ('r-v5', 'coord', 'agent', 'failed', 1, 'th-v5', 't-v5', '2026-12-20T00:00:00Z'), ('r-stale', 'coord', 'agent', 'failed', 2, 'th-stale', 't-old', '2026-12-20T00:05:00Z'), ('r-ok2', 'coord', 'agent', 'completed', 2, 'th-ok2', 't-ok2', '2026-12-20T00:06:00Z'), ('r-retry', 'coord', 'agent', 'completed', 2, 'th-new', 't-new', '2026-12-20T00:07:00Z')`;
      // The step row keeps only its last thread; the message id a workflow sent finds the first one.
      const sent = JSON.stringify({
        userMessageId: yield* workflowAgentMessageId("r-retry/coord/0"),
      });
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES ('t-first', 'th-first', 1, 'codex', 'failed', '2026-12-20T00:07:00Z', ${sent}), ('t-direct', 'th-first', 2, 'codex', 'completed', '2026-12-20T00:08:00Z', '{"userMessageId":"human"}')`;
      yield* sql`PRAGMA reverse_unordered_selects = ON`;
      yield* runJeonGuMigrations();
      const rows = yield* sql<{
        r: string;
        a: number;
        t: string;
        u: string;
      }>`SELECT run_id AS r, attempt AS a, thread_id AS t, turn_id AS u FROM jeongu_workflow_step_threads ORDER BY run_id, attempt`;
      assert.deepStrictEqual(
        rows.map((x) => `${x.r}:${x.a}:${x.t}:${x.u}`),
        [
          "r-ok2:2:th-ok2:t-ok2",
          "r-retry:1:th-first:t-first",
          "r-retry:2:th-new:t-new",
          "r-v5:1:th-v5:t-v5",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("marks threads a scheduled task made, not threads it only posted into", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
      const at = "2026-12-20T00:00:00.000Z";
      const store = (id: string, version: number, type: string, commandId: string) => sql`
        INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, actor_kind, payload_json, metadata_json, application_event_version)
        VALUES (${`${id}:${version}`}, 'thread', ${id}, ${version}, ${type}, ${at}, ${commandId}, 'user', ${`{"id":"${id}","lineage":{"rootThreadId":"${id}"}}`}, '{}', 2)
      `;
      for (const id of ["made", "posted-into"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, ${`{"id":"${id}","lineage":{"rootThreadId":"${id}"}}`})
        `;
      }
      yield* store("made", 1, "thread.created", "scheduled-task:task:1");
      yield* store("made", 2, "thread.metadata-updated", "command:rename");
      yield* store("posted-into", 1, "thread.created", "command:launch");
      yield* store("posted-into", 2, "thread.metadata-updated", "scheduled-task:task:2");

      yield* runJeonGuMigrations();
      const marked = yield* sql<{ readonly source: string }>`
        SELECT thread_id AS source FROM orchestration_v2_projection_threads
        WHERE json_extract(payload_json, '$.lineage.scheduledTask') = 1
        UNION ALL
        SELECT event_id FROM orchestration_events
        WHERE json_extract(payload_json, '$.lineage.scheduledTask') = 1
        ORDER BY source
      `;
      assert.deepStrictEqual(
        marked.map((row) => row.source),
        ["made", "made:1", "made:2"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
