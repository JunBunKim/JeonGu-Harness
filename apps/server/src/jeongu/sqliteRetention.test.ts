import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CommandId, ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { compactDynamicToolOutput, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeDynamicToolItem,
  makeThread,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Holds from "./settlementHolds.ts";
import * as R from "./sqliteRetention.ts";
import * as Cli from "./sqliteRetentionCli.ts";

const NOW = DateTime.makeUnsafe("2026-12-18T12:00:00.000Z");
const D8 = DateTime.subtract(NOW, { days: 8 });
const D6 = DateTime.subtract(NOW, { days: 6 });
const D8_ISO = DateTime.formatIso(D8);
const NOW_ISO = DateTime.formatIso(NOW);
const BIG = "x".repeat(5000);
const SMALL = "y".repeat(4096);
const tid = (id: string) => ThreadId.make(id);
const encThread = Schema.encodeSync(OrchestrationV2AppThreadJson);
const encItem = Schema.encodeSync(OrchestrationV2TurnItemJson);
const settled = (at: DateTime.Utc) => ({ settledOverride: "settled" as const, settledAt: at });
const rel = (k: "subagent" | "fork", r: ThreadId, p: ThreadId = r) => ({
  lineage: { rootThreadId: r, parentThreadId: p, relationshipToParent: k },
});
const compactN = () =>
  R.compactSettledSubagentToolOutputs({ now: NOW }).pipe(Effect.map((x) => x.compactedItemCount));

const putThread = (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  over: Partial<OrchestrationV2AppThread> = {},
) => {
  const t = makeThread(id, D8, over);
  const ts = DateTime.formatIso(t.updatedAt);
  const del = t.deletedAt === null ? null : DateTime.formatIso(t.deletedAt);
  return sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${t.id}, ${t.projectId}, ${t.title}, ${t.providerInstanceId}, ${t.runtimeMode},
      ${t.interactionMode}, NULL, ${ts}, ${ts}, NULL, ${del}, ${JSON.stringify(encThread(t))}
    )
  `;
};

const putItem = (sql: SqlClient.SqlClient, item: OrchestrationV2TurnItem) => sql`
  INSERT INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json
  ) VALUES (
    ${item.id}, ${item.threadId}, NULL, NULL, NULL, NULL, NULL, ${item.ordinal},
    ${item.type}, ${item.status}, ${D8_ISO}, ${JSON.stringify(encItem(item))}
  )
`;

const putCmd = (sql: SqlClient.SqlClient, t: ThreadId, id: string, output: string, ordinal = 1) =>
  putItem(sql, {
    ...makeDynamicToolItem(t, TurnItemId.make(id), D8, { ordinal }),
    type: "command_execution",
    title: "cmd",
    input: "echo hi",
    output,
  });

const readOut = (sql: SqlClient.SqlClient, id: string) =>
  sql<{ readonly output: string | null }>`
    SELECT json_extract(payload_json, '$.output') AS output
    FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${id}
  `.pipe(Effect.map((rows) => rows[0]?.output ?? null));

const settingsOf = (sqliteRetentionEnabled: boolean) =>
  Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, sqliteRetentionEnabled }),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);

const stubAdapter = {
  instanceId: TEST_PROVIDER_INSTANCE_ID,
  driver: TEST_PROVIDER_DRIVER,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

describe("sqliteRetention", () => {
  it.effect(
    "prunes >7d >4KiB subagents, skips 6d/<=4KiB/top-level/fork/orphan, decodes cleanly",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const proj = yield* ProjectionStore.ProjectionStoreV2;
        const [r8, s8, r6, s6, f8, orpRoot, orpParent] = [
          "r8",
          "s8",
          "r6",
          "s6",
          "f8",
          "orpRoot",
          "orpParent",
        ].map(tid);
        yield* putThread(sql, r8!, settled(D8));
        yield* putThread(sql, s8!, { ...settled(D8), ...rel("subagent", r8!) });
        yield* putThread(sql, f8!, { ...settled(D8), ...rel("fork", r8!) });
        yield* putThread(sql, r6!, settled(D6));
        yield* putThread(sql, s6!, { ...settled(D6), ...rel("subagent", r6!) });
        yield* putThread(sql, orpRoot!, { ...settled(D8), ...rel("subagent", tid("nr"), r8!) });
        yield* putThread(sql, orpParent!, { ...settled(D8), ...rel("subagent", r8!, tid("np")) });

        const mcpOut = {
          [MCP_APP_OUTPUT_KEY]: {
            server: "demo",
            tool: "widget",
            resourceUri: "ui://demo/w",
            display: "inline",
          },
          result: { content: [{ type: "text", text: BIG }] },
        };
        yield* putCmd(sql, s8!, "i:cmd", BIG, 1);
        yield* putItem(
          sql,
          makeDynamicToolItem(s8!, TurnItemId.make("i:mcp"), D8, {
            toolName: "demo.widget",
            output: mcpOut,
            ordinal: 2,
          }),
        );
        yield* putCmd(sql, s8!, "i:sm", SMALL, 3);
        for (const [t, id] of [
          [s6!, "i:s6"],
          [r8!, "i:r8"],
          [f8!, "i:f8"],
          [orpRoot!, "i:orpRoot"],
          [orpParent!, "i:orpParent"],
        ] as const) {
          yield* putCmd(sql, t, id, BIG);
        }

        const plan = yield* R.explainCompactionQueryPlan({ now: NOW });
        assert.isTrue(
          plan.some((line) => line.includes("orchestration_v2_projection_threads_root_thread_idx")),
          `expected root_thread_idx in query plan:\n${plan.join("\n")}`,
        );
        assert.isTrue(
          plan.some((line) =>
            line.includes("orchestration_v2_projection_turn_items_thread_type_idx"),
          ),
          `expected turn_items_thread_type_idx in query plan:\n${plan.join("\n")}`,
        );
        assert.isFalse(
          plan.some((line) => /\bSCAN m\b/.test(line)),
          `unexpected full thread scan in family check:\n${plan.join("\n")}`,
        );

        const pre = yield* R.inspectSettledSubagentToolOutputs({ now: NOW });
        assert.deepStrictEqual([pre.candidateThreadCount, pre.candidateItemCount], [1, 2]);
        assert.isAbove(pre.estimatedReclaimableBytes, 9000);

        const pauses: Array<number> = [];
        const res = yield* R.compactSettledSubagentToolOutputs({
          now: NOW,
          batchSize: 1,
          betweenBatches: (ms) => Effect.sync(() => void pauses.push(R.dutyCyclePauseMs(ms))),
        });
        assert.deepStrictEqual([res.compactedItemCount, res.batchCount, pauses.length], [2, 2, 2]);
        assert.equal(R.dutyCyclePauseMs(10), 90);

        const cmd = yield* proj.getTurnItem({ threadId: s8!, itemId: TurnItemId.make("i:cmd") });
        const dyn = yield* proj.getTurnItem({ threadId: s8!, itemId: TurnItemId.make("i:mcp") });
        assert.equal(
          cmd?.type === "command_execution" ? cmd.output : null,
          R.PRUNED_TOOL_OUTPUT_PLACEHOLDER,
        );
        assert.equal(dyn?.type, "dynamic_tool");
        if (dyn?.type === "dynamic_tool") {
          assert.equal(dyn.output, R.PRUNED_TOOL_OUTPUT_PLACEHOLDER);
          assert.isUndefined(mcpAppFromToolItem(dyn));
          assert.isUndefined(compactDynamicToolOutput(dyn.output));
        }
        for (const [id, want] of [
          ["i:sm", SMALL],
          ["i:s6", BIG],
          ["i:r8", BIG],
          ["i:f8", BIG],
          ["i:orpRoot", BIG],
          ["i:orpParent", BIG],
        ] as const) {
          assert.equal(yield* readOut(sql, id), want);
        }
      }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
  );

  it.effect("protects active families, live run-forks of deleted sources, holds, and outbox", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const [root, sub, fork, leaf] = [tid("fr"), tid("fs"), tid("fk"), tid("fl")];
      yield* putThread(sql, root);
      yield* putThread(sql, sub, { ...settled(D8), ...rel("subagent", root) });
      yield* putCmd(sql, sub, "i:fam", BIG);
      assert.equal(yield* compactN(), 0);

      // Root settled < 7d ago still blocks its > 7d-settled subagent.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledOverride', 'settled', '$.settledAt', ${DateTime.formatIso(D6)})
        WHERE thread_id = ${root}
      `;
      assert.equal(yield* compactN(), 0);

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET deleted_at = ${D8_ISO}, payload_json = json_set(payload_json, '$.deletedAt', ${D8_ISO})
        WHERE thread_id = ${root}
      `;
      yield* putThread(sql, fork, {
        ...settled(D8),
        ...rel("fork", root),
        forkedFrom: { type: "run", threadId: root, runId: RunId.make("run:1") },
      });
      assert.equal(yield* compactN(), 0);

      // Once the fork is deleted and its row damaged, a live fork of it still shows the source.
      yield* putThread(sql, leaf, {
        ...settled(D8),
        ...rel("fork", root, fork),
        forkedFrom: { type: "run", threadId: fork, runId: RunId.make("run:2") },
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json
        ) VALUES ('transfer:fork', ${root}, ${fork}, 'fork', 'consumed', ${D8_ISO}, '{}')
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads SET deleted_at = ${D8_ISO}, payload_json = ''
        WHERE thread_id = ${fork}
      `;
      assert.equal(yield* compactN(), 0);
      assert.equal(yield* readOut(sql, "i:fam"), BIG);

      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${D8_ISO} WHERE thread_id = ${leaf}`;
      const hold = (expiresAt: string) =>
        Holds.upsertSettlementHold({
          threadId: root,
          holdKind: "proposal_card",
          holdKey: "h1",
          reason: "hold",
          createdAt: D8_ISO,
          expiresAt,
        });
      yield* hold(DateTime.formatIso(DateTime.add(NOW, { hours: 1 })));
      assert.equal(yield* compactN(), 0);

      yield* hold(NOW_ISO);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json,
          status, attempt_count, available_at, created_at, updated_at
        ) VALUES ('e:1', 'c:1', ${root}, 'thread-title.generate', '{}', 'pending', 0, ${NOW_ISO}, ${NOW_ISO}, ${NOW_ISO})
      `;
      assert.equal(yield* compactN(), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'e:1'`;
      assert.equal(yield* compactN(), 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("blocks compaction when reopened via real thread.unsettle", () => {
    const dbLayer = SqlitePersistence.layerMemory;
    const layer = Layer.mergeAll(
      dbLayer,
      ProviderReplayHarness.layerWithRegistry(
        { name: "sqlite-retention-unsettle" },
        ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
        { databaseLayer: dbLayer, runEffectWorker: false },
      ),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orch = yield* Orchestrator.OrchestratorV2;
      const [rootId, subId] = [tid("ur"), tid("us")];
      yield* orch.dispatch({
        type: "thread.create",
        commandId: CommandId.make("c:r"),
        threadId: rootId,
        projectId: ProjectId.make("p:u"),
        title: "Root",
        modelSelection: TEST_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orch.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("c:s"),
        threadId: rootId,
        settledAt: D8,
      });
      yield* putThread(sql, subId, { ...settled(D8), ...rel("subagent", rootId) });
      yield* putCmd(sql, subId, "i:u", BIG);
      assert.equal(
        (yield* R.inspectSettledSubagentToolOutputs({ now: NOW })).candidateItemCount,
        1,
      );

      yield* orch.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("c:u"),
        threadId: rootId,
        reason: "user",
      });
      assert.equal(yield* compactN(), 0);
      assert.equal(yield* readOut(sql, "i:u"), BIG);
    }).pipe(Effect.provide(layer));
  });
  it.effect("makes zero writes when opt-in is false and runs dry-run CLI strictly read-only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dbPath = (yield* Path.Path).join(
        yield* fs.makeTempDirectoryScoped({ prefix: "ret-" }),
        "statev2.sqlite",
      );
      const withDb = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        eff.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const sweep = (on: boolean) =>
        R.runSqliteRetentionSweepIfEnabled({ now: NOW }).pipe(Effect.provide(settingsOf(on)));
      yield* withDb(
        Effect.gen(function* () {
          yield* runMigrations();
          const sql = yield* SqlClient.SqlClient;
          const [r, s] = [tid("or"), tid("os")];
          yield* putThread(sql, r, settled(D8));
          yield* putThread(sql, s, { ...settled(D8), ...rel("subagent", r) });
          yield* putCmd(sql, s, "i:opt", BIG);
          assert.isNull(yield* sweep(false));
          assert.equal(yield* readOut(sql, "i:opt"), BIG);
        }),
      );

      assert.include(Cli.toReadOnlySqliteUri(dbPath), "mode=ro");
      let [stderr, stdout] = ["", ""];
      const runCli = (args: ReadonlyArray<string>) =>
        Effect.promise(() =>
          Cli.runSqliteRetentionCli(args, {
            writeStdout: (t) => void (stdout += t),
            writeStderr: (t) => void (stderr += t),
          }),
        );
      assert.equal(yield* runCli(["--db", dbPath]), 1);
      assert.include(stderr, "--dry-run");
      assert.equal(yield* runCli(["--db", dbPath, "--dry-run", "--now", NOW_ISO]), 0);
      const report = JSON.parse(stdout) as Cli.SqliteRetentionCliReport;
      assert.deepStrictEqual(
        [report.dryRun, report.candidateThreadCount, report.candidateItemCount],
        [true, 1, 1],
      );
      assert.isAbove(report.estimatedReclaimableBytes, 4900);

      yield* withDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.equal(yield* readOut(sql, "i:opt"), BIG);
          assert.equal((yield* sweep(true))?.compactedItemCount, 1);
          assert.equal(yield* readOut(sql, "i:opt"), R.PRUNED_TOOL_OUTPUT_PLACEHOLDER);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sweeps orphaned holds and halts when sqliteRetentionEnabled becomes false", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* ServerSettings.ServerSettingsService;
      const [root, sub] = [tid("stop-r"), tid("stop-s")];
      yield* putThread(sql, root, settled(D8));
      yield* putThread(sql, sub, { ...settled(D8), ...rel("subagent", root) });
      yield* putCmd(sql, sub, "i:b1", BIG, 1);
      yield* putCmd(sql, sub, "i:b2", BIG, 2);
      yield* sql`INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at) VALUES (${root}, 'proposal_card', 'o', 'o', ${D8_ISO}, NULL)`;
      const res = yield* R.runSqliteRetentionSweepIfEnabled({
        now: NOW,
        batchSize: 1,
        betweenBatches: () =>
          settings
            .updateSettings({ sqliteRetentionEnabled: false })
            .pipe(Effect.asVoid, Effect.orDie),
      });
      assert.equal(res?.compactedItemCount, 1);
      assert.deepStrictEqual(
        [yield* readOut(sql, "i:b1"), yield* readOut(sql, "i:b2")].toSorted(),
        [BIG, R.PRUNED_TOOL_OUTPUT_PLACEHOLDER].toSorted(),
      );
      assert.isNull(yield* R.runSqliteRetentionSweepIfEnabled({ now: NOW }));
      assert.deepStrictEqual(yield* Holds.listActiveSettlementHolds(root, NOW_ISO), []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeSqliteClient.layer({ filename: ":memory:" }),
          ServerSettings.layerTest({ sqliteRetentionEnabled: true }),
        ),
      ),
    ),
  );
});
