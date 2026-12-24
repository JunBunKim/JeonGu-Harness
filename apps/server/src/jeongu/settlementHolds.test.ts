import { assert, describe, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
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

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProviderReplayHarness.layerWithRegistry(
    { name: "settlement-holds" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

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
});
