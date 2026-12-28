import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SettlementHolds from "./settlementHolds.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for settlement guards"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerServer = (layerDatabase: typeof SqlitePersistence.layerMemory) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "settlement-holds" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
const layerOrchestrator = layerServer(SqlitePersistence.layerMemory);

describe("settlementHolds", () => {
  it.effect("upserts, lists active holds excluding expired rows, and releases holds", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const [threadId, otherId] = [
        ThreadId.make("thread:holds:a"),
        ThreadId.make("thread:holds:b"),
      ];
      const [baseIso, laterIso] = ["2026-12-18T12:00:00.000Z", "2026-12-18T12:10:00.000Z"];
      for (const [id, holdKind, holdKey, reason, createdAt, expiresAt] of [
        [threadId, "proposal_card", "card-1", "pending approval", baseIso, null],
        [threadId, "timer", "timer-1", "scheduled followup", "2026-12-18T12:01:00.000Z", laterIso],
        [threadId, "claim", "expired-at-boundary", "expired", "2026-12-18T11:50:00.000Z", baseIso],
        [otherId, "proposed_plan", "plan-other", "other thread", baseIso, null],
      ] as const) {
        yield* SettlementHolds.upsertSettlementHold({
          threadId: id,
          holdKind,
          holdKey,
          reason,
          createdAt,
          expiresAt,
        });
      }

      const active = yield* SettlementHolds.listActiveSettlementHolds(threadId, baseIso);
      assert.deepStrictEqual(
        active.map((h) => [h.holdKind, h.holdKey, h.reason, h.expiresAt]),
        [
          ["proposal_card", "card-1", "pending approval", null],
          ["timer", "timer-1", "scheduled followup", laterIso],
        ],
      );

      yield* SettlementHolds.upsertSettlementHold({
        threadId,
        holdKind: "proposal_card",
        holdKey: "card-1",
        reason: "revised approval",
        createdAt: baseIso,
      });
      assert.deepStrictEqual(
        (yield* SettlementHolds.listActiveSettlementHolds(threadId, laterIso)).map((h) => [
          h.holdKey,
          h.reason,
        ]),
        [["card-1", "revised approval"]],
      );

      const key = { threadId, holdKind: "proposal_card" as const, holdKey: "card-1" };
      yield* SettlementHolds.releaseSettlementHold(key);
      yield* SettlementHolds.releaseSettlementHold(key);
      assert.deepStrictEqual(
        (yield* SettlementHolds.listActiveSettlementHolds(threadId, baseIso)).map((h) => h.holdKey),
        ["timer-1"],
      );
      assert.lengthOf(yield* SettlementHolds.listActiveSettlementHolds(otherId, baseIso), 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("blocks on every hold kind, settles on handed_off, and enforces read+1h boundaries", () => {
    const runAt = Date.parse("2026-12-18T10:00:00.000Z");
    const visitAt = Date.parse("2026-12-18T10:05:00.000Z");
    const delay = SettlementHolds.READ_SETTLE_DELAY_MS;
    const decide = (overrides: Partial<SettlementHolds.JeonGuSettlementDecisionInput>) =>
      SettlementHolds.resolveJeonGuSettlementDecision({
        activeHolds: [],
        handedOffAtMs: null,
        lastVisitedAtMs: visitAt,
        latestRunCompletedAtMs: runAt,
        nowMs: visitAt + delay,
        ...overrides,
      });

    for (const holdKind of SettlementHolds.SETTLEMENT_HOLD_KINDS) {
      assert.deepStrictEqual(decide({ activeHolds: [{ holdKind }], handedOffAtMs: visitAt }), {
        settle: false,
        reason: "active_holds",
        holdKinds: [holdKind],
      });
    }
    const notDue = { settle: false, reason: "not_due" } as const;
    const cases: ReadonlyArray<
      readonly [Partial<SettlementHolds.JeonGuSettlementDecisionInput>, ReturnType<typeof decide>]
    > = [
      [
        { handedOffAtMs: visitAt, lastVisitedAtMs: null, nowMs: visitAt },
        { settle: true, reason: "handed_off", settledAtMs: visitAt },
      ],
      [{ handedOffAtMs: runAt - 1_000, lastVisitedAtMs: null }, notDue],
      [{ nowMs: visitAt + delay - 1_000 }, notDue],
      [{}, { settle: true, reason: "read_plus_1h", settledAtMs: visitAt }],
      [{ lastVisitedAtMs: runAt - 1_000 }, notDue],
      [{ lastVisitedAtMs: null }, notDue],
    ];
    for (const [overrides, expected] of cases) {
      assert.deepStrictEqual(decide(overrides), expected);
    }
  });

  it.effect("rejects thread.auto-settle when a thread.visit occurred after snapshotAt", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:auto-settle:visit-race");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:visit-race"),
        threadId,
        projectId: ProjectId.make("project:visit-race"),
        title: "Visit race thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const readThread = () =>
        orchestrator.getThreadProjection(threadId).pipe(Effect.map((p) => p.thread));
      const snapshotAt = (yield* readThread()).updatedAt;
      const visitedAt = DateTime.add(snapshotAt, { seconds: 5 });
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("visit:visit-race"),
        threadId,
        visitedAt: DateTime.formatIso(visitedAt),
      });

      const afterVisit = yield* readThread();
      assert.deepStrictEqual(
        [
          DateTime.toEpochMillis(afterVisit.updatedAt),
          DateTime.toEpochMillis(afterVisit.lastVisitedAt!),
        ],
        [DateTime.toEpochMillis(snapshotAt), DateTime.toEpochMillis(visitedAt)],
      );

      const rejected = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("auto-settle:visit-race:stale"),
          threadId,
          snapshotAt,
        })
        .pipe(Effect.flip);
      assert.instanceOf(rejected, Orchestrator.OrchestratorDispatchError);
      assert.isNull((yield* readThread()).settledOverride);

      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle:visit-race:fresh"),
        threadId,
        snapshotAt: visitedAt,
      });
      assert.equal((yield* readThread()).settledOverride, "settled");
    }).pipe(Effect.provide(layerOrchestrator)),
  );

  it.effect("a hold an old bot team card left behind no longer keeps its chat from settling", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-old-team-hold-" });
      const start = () =>
        Effect.provide(
          layerServer(
            Layer.orDie(
              SqlitePersistence.layerFromPath(`${home}/statev2.sqlite`).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
        );
      const team = ThreadId.make("thread:old-team-card");
      const ordinary = ThreadId.make("thread:ordinary-card");
      const at = DateTime.makeUnsafe("2026-12-26T12:00:00.000Z");
      const iso = DateTime.formatIso(at);
      // An ordinary card can have the very title the server gave every team card's hold.
      const title = "Bot team setup";
      const rows = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT thread_id, hold_key, reason FROM jeongu_settlement_holds ORDER BY 1`,
      );
      const saved = [
        { thread_id: team, hold_key: "team-1", reason: `Pending proposal card: ${title}` },
        { thread_id: ordinary, hold_key: "card-1", reason: `Pending proposal card: ${title}` },
      ].toSorted((left, right) => left.thread_id.localeCompare(right.thread_id));

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const post = (threadId: ThreadId, card: object) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              projectId: ProjectId.make("project:old-team-hold"),
              title: "Setup",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* projections.apply({
              id: EventId.make(`card:${threadId}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                id: TurnItemId.make(`item:${threadId}`),
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Card",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                type: "system_notice",
                message: "A card",
                ...card,
              },
            });
          });
        yield* post(team, { teamSetupProposal: { proposalId: "team-1", status: "pending" } });
        yield* post(ordinary, {
          proposalCard: {
            cardId: "card-1",
            title,
            draftPath: "C:/work/draft.md",
            sha256: "a".repeat(64),
            body: "## Summary\n",
            gate: {
              code: "READY",
              ok: true,
              line: "GATE_STAMP: READY",
              families: [],
              reviewThreadIds: [],
              checkedAt: iso,
            },
            decision: "pending",
          },
        });
        // Written as the server that posted the team card did.
        yield* sql`INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at)
          VALUES (${team}, 'proposal_card', 'team-1', ${`Pending proposal card: ${title}`}, ${iso}, NULL)`;
        assert.deepEqual(yield* rows, saved);
      }).pipe(start());

      yield* Effect.gen(function* () {
        assert.deepEqual(yield* rows, saved, "starting on the old database removes no row");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const settle = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const { thread } = yield* orchestrator.getThreadProjection(threadId);
            yield* orchestrator.dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`auto-settle:${threadId}`),
              threadId,
              snapshotAt: thread.updatedAt,
            });
          });
        const refused = yield* Effect.flip(settle(ordinary));
        assert.include(String((refused as { cause?: unknown }).cause), "active settlement hold");
        yield* settle(team);
        assert.equal(
          (yield* orchestrator.getThreadProjection(team)).thread.settledOverride,
          "settled",
        );
      }).pipe(start());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
