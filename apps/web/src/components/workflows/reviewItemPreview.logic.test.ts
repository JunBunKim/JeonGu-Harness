import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import * as Snooze from "./reviewItemPreview.logic";
import { parseReviewMarkSeconds } from "./reviewItemPreview.logic";

describe("reviewItemPreview.logic", () => {
  it("parses review mark timestamps and rejects unknown-timebase frames", () => {
    expect(parseReviewMarkSeconds({ at: "0:04" })).toBe(4);
    expect(parseReviewMarkSeconds({ at: "1:02:03.5" })).toBe(3723.5);
    expect(parseReviewMarkSeconds({ at: "12.5s" })).toBe(12.5);
    expect(parseReviewMarkSeconds({ frame: 45 })).toBeNull();
    expect(parseReviewMarkSeconds({ at: "bad" })).toBeNull();
  });

  it("scopes snooze keys by environment and askedAt and counts/clears by run", () => {
    const [A, B] = [EnvironmentId.make("env-a"), EnvironmentId.make("env-b")];
    const [k1, k2] = [
      Snooze.workflowSnoozeKey(A, "r1:q1:t0"),
      Snooze.workflowSnoozeKey(A, "r1:q2:t1"),
    ];
    const sn = Snooze.withWorkflowQuestionSnooze(
      Snooze.withWorkflowQuestionSnooze({}, k1, true, "t0"),
      k2,
      true,
      "t1",
    );
    expect([
      Snooze.isWorkflowRowSnoozed(sn, A, "r1:q1:t0"),
      Snooze.isWorkflowRowSnoozed(sn, B, "r1:q1:t0"),
      Snooze.isWorkflowRowSnoozed(sn, A, "r1:q1:t9"),
      Snooze.unlistedSnoozedRuns(sn, A, new Set(["r2"])),
      Snooze.withoutRunSnoozes(sn, A, "r1"),
    ]).toEqual([true, false, false, [{ runId: "r1", count: 2 }], {}]);
    const rk = Snooze.workflowRestoredRunKey(A, "r1");
    const rm = Snooze.withRestoredWorkflowRun({}, rk, true, "t0");
    expect(Snooze.withRestoredWorkflowRun(rm, rk, true, "t1")).toBe(rm);
    expect([Snooze.restoredWorkflowRunIds(rm, A), Snooze.restoredWorkflowRunIds(rm, B)]).toEqual([
      ["r1"],
      [],
    ]);
    expect(Snooze.withRestoredWorkflowRun(rm, rk, false)).toEqual({});
  });
});
