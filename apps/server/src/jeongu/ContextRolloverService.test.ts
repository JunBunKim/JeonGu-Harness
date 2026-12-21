import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readLatestRolloverEpoch } from "../../testkit/RolloverEpoch.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  RolloverIntegrityError,
  evaluateTurnBoundaryRollover,
  findRolloverHistoryGaps,
  recordRolloverEpochInTransaction,
  type RecordRolloverEpochInput,
  resolveRolloverThreshold,
} from "./ContextRolloverService.ts";

const recordRolloverEpoch = (input: RecordRolloverEpochInput) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(recordRolloverEpochInTransaction(sql, input)),
  );

const validIntegrity = {
  sourceWorkspacePath: "C:\\repo\\project",
  targetWorkspacePath: "C:/repo/project",
  sourceRuntimeMode: "auto" as const,
  targetRuntimeMode: "auto" as const,
  sourceInteractionMode: "default" as const,
  targetInteractionMode: "default" as const,
  senderThreadId: "native-0",
  recipientThreadId: "native-1",
};

const baseEpoch = {
  threadId: "thread-1",
  providerThreadId: "prov-1",
  previousNativeThreadId: "native-0",
  newNativeThreadId: "native-1",
  triggerTokens: 310_000,
  thresholdTokens: 300_000,
};

describe("ContextRolloverService", () => {
  it("resolves driver thresholds, applies the 75% window cap, and gates turn-boundary triggers", () => {
    assert.strictEqual(resolveRolloverThreshold("claudeAgent"), 300_000);
    assert.strictEqual(resolveRolloverThreshold("codex"), 180_000);
    assert.strictEqual(resolveRolloverThreshold("antigravity"), 200_000);
    assert.strictEqual(resolveRolloverThreshold("otherDriver"), 200_000);
    assert.strictEqual(resolveRolloverThreshold("claudeAgent", 200_000), 150_000);
    assert.strictEqual(resolveRolloverThreshold("codex", 128_000), 96_000);
    assert.strictEqual(resolveRolloverThreshold("codex", 400_000), 180_000);
    assert.strictEqual(resolveRolloverThreshold("codex", 0), 180_000);

    const evalRollover = evaluateTurnBoundaryRollover;
    assert.deepStrictEqual(
      evalRollover({ enabled: true, driver: "claudeAgent", usedTokens: 300_000 }),
      { shouldRollover: true, triggerTokens: 300_000, thresholdTokens: 300_000 },
    );
    assert.isFalse(
      evalRollover({ enabled: true, driver: "claudeAgent", usedTokens: 299_999 }).shouldRollover,
    );
    assert.isFalse(
      evalRollover({ enabled: true, driver: "codex", usedTokens: 179_999 }).shouldRollover,
    );
    assert.deepStrictEqual(evalRollover({ enabled: true, driver: "codex", usedTokens: 180_000 }), {
      shouldRollover: true,
      triggerTokens: 180_000,
      thresholdTokens: 180_000,
    });
    assert.isFalse(
      evalRollover({ enabled: false, driver: "codex", usedTokens: 200_000 }).shouldRollover,
    );
    assert.isFalse(
      evalRollover({ enabled: true, driver: "codex", usedTokens: 200_000, hasPendingWork: true })
        .shouldRollover,
    );
    assert.isTrue(
      evalRollover({
        enabled: true,
        driver: "codex",
        usedTokens: 96_000,
        modelContextWindow: 128_000,
      }).shouldRollover,
    );
  });

  it.effect("records monotonic epochs per thread in SQLite via runMigrations()", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      assert.isNull(yield* readLatestRolloverEpoch("thread-1"));

      const receipt = { ...baseEpoch, threadRunId: "run-1", integrity: validIntegrity };
      const first = yield* recordRolloverEpoch(receipt);
      const replay = yield* recordRolloverEpoch({ ...receipt, triggerTokens: 400_000 });
      assert.deepStrictEqual(replay, first);
      const conflicts = [{ previousNativeThreadId: null }, { newNativeThreadId: "native-2" }];
      for (const conflict of conflicts) {
        const error = yield* Effect.flip(recordRolloverEpoch({ ...receipt, ...conflict }));
        assert.equal(error._tag, "RolloverConflictError");
      }
      const second = yield* recordRolloverEpoch({
        ...baseEpoch,
        previousNativeThreadId: "native-1",
        newNativeThreadId: "native-2",
        triggerTokens: 305_000,
      });
      const otherThread = yield* recordRolloverEpoch({
        ...baseEpoch,
        threadId: "thread-2",
        providerThreadId: "prov-2",
        triggerTokens: 160_000,
        thresholdTokens: 150_000,
      });

      assert.strictEqual(first.epoch, 1);
      assert.isTrue(first.handoffVerified);
      assert.strictEqual(second.epoch, 2);
      assert.isFalse(second.handoffVerified);
      assert.strictEqual(otherThread.epoch, 1);
      assert.deepStrictEqual(yield* readLatestRolloverEpoch("thread-1"), second);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("matches exact rollover turns and overlapping legacy windows one to one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const at = (second: string) => `2026-01-01T00:00:${second}.000Z`;
      const rollover = { triggerTokens: 310000, thresholdTokens: 300000 };
      for (const [id, second] of [
        ["a", "00"],
        ["b", "05"],
        ["c", "30"],
        ["d", "40"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES (${id}, 'th', ${id}, 1, 'handoff', 'completed', ${at("59")},
            ${JSON.stringify({ startedAt: at(second), rollover })})`;
      }
      yield* sql`INSERT INTO jeongu_rollover_epochs
        (thread_id, epoch, provider_thread_id, thread_run_id, trigger_tokens, threshold_tokens, created_at)
        VALUES ('th', 1, 'p', NULL, 310000, 300000, ${at("04")}),
               ('th', 2, 'p', 'c', 123, 120, ${at("01")}),
               ('th', 3, 'p', 'other', 310000, 300000, ${at("40")})`;
      const gaps = findRolloverHistoryGaps(sql, ["th"]);
      const gap = (threadRunId: string, second: string) => ({
        threadId: "th",
        threadRunId,
        ...rollover,
        occurredAt: at(second),
      });
      assert.sameDeepMembers([...(yield* gaps)], [gap("a", "00"), gap("d", "40")]);
      // The new epoch can cover only b, freeing the first epoch to cover a.
      yield* sql`INSERT INTO jeongu_rollover_epochs
        (thread_id, epoch, provider_thread_id, trigger_tokens, threshold_tokens, created_at)
        VALUES ('th', 4, 'p', 310000, 300000, ${at("09")})`;
      assert.deepStrictEqual(yield* gaps, [gap("d", "40")]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("fails closed with RolloverIntegrityError and writes zero rows on violations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const failure = yield* Effect.flip(
        recordRolloverEpoch({
          ...baseEpoch,
          threadId: "thread-bad",
          newNativeThreadId: "native-0",
          integrity: {
            ...validIntegrity,
            targetWorkspacePath: "C:/other/workspace",
            targetRuntimeMode: "full-access",
            recipientThreadId: "native-0",
          },
        }),
      );

      assert.instanceOf(failure, RolloverIntegrityError);
      assert.deepStrictEqual(
        failure.violations.map((v) => v.kind),
        ["workspace_mismatch", "permission_escalation", "sender_recipient_collision"],
      );
      const [countRow] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM jeongu_rollover_epochs WHERE thread_id = 'thread-bad'
      `;
      assert.strictEqual(countRow?.count, 0);
      assert.isNull(yield* readLatestRolloverEpoch("thread-bad"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
