// Proposal cards and review badges ride on existing turn-item types as extra fields, never as a
// new type: ProjectionStore decodes stored items against a closed union and fails the whole
// thread on an unknown type. This pins the two facts that design rests on, so a build without the
// proposal-gate commits still opens every thread they wrote.
import { OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema));

const base = {
  id: "turn-item-1",
  threadId: "thread-1",
  runId: "run-1",
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: "2026-12-10T18:00:00.000Z",
  completedAt: "2026-12-10T18:00:00.000Z",
  updatedAt: "2026-12-10T18:00:00.000Z",
};

describe("turn-item storage stays readable by builds that predate a field", () => {
  it("drops fields it does not know on a known type", () => {
    const item = decode(
      JSON.stringify({
        ...base,
        type: "system_notice",
        message: "Proposal for approval",
        aFieldFromALaterBuild: { anything: true },
      }),
    );
    assert.strictEqual(item.type, "system_notice");
    assert.isFalse("aFieldFromALaterBuild" in item);
  });

  it("refuses a type it does not know, which is why cards never add one", () => {
    assert.throws(() =>
      decode(JSON.stringify({ ...base, type: "proposal_card_from_a_later_build" })),
    );
  });
});
