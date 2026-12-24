import { RunId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import type { WorkRun } from "./graph.ts";
import {
  distinctWorkRuns,
  measureRunDelay,
  measureWorkQueue,
  measureWorkRates,
  rankWorkSpans,
  readWorkPressure,
} from "./measures.ts";
import { createWorkResponsiveness } from "./responsiveness.ts";
import { deriveWorkGraph, threadWorkKey } from "./sources.ts";
import {
  at,
  childShell,
  environmentId,
  leadId,
  leadKey,
  minute,
  nativeTask,
  projection,
  requestItem,
  sources,
  startMs,
} from "./workTestFixtures.ts";

const ms = (minutes: number | null) => (minutes === null ? null : startMs + minutes * minute);
const run = (
  id: string,
  status: WorkRun["status"],
  [requested, started, ended]: readonly [number | null, number | null, number | null],
  queuePosition: number | null = null,
): WorkRun => ({
  environmentId,
  runId: RunId.make(id),
  status,
  requestedAtMs: ms(requested),
  startedAtMs: ms(started),
  endedAtMs: ms(ended),
  queuePosition,
  attempts: [],
});
const rates = (runs: ReadonlyArray<WorkRun>, snapshot: number, complete = true) =>
  measureWorkRates({ runs, snapshotMs: ms(snapshot)!, complete, requestedAtMs: ms(0) });

describe("work measures", () => {
  it("reports each run's delay and rejects impossible intervals", () => {
    expect(measureRunDelay(run("a", "completed", [1, 3, 10]), ms(20)!)).toEqual({
      requestToStartMs: 2 * minute,
      executionMs: 7 * minute,
    });
    expect(measureRunDelay(run("a", "running", [1, 3, null]), ms(20)!)).toEqual({
      requestToStartMs: 2 * minute,
      executionMs: 17 * minute,
    });
    // An ended run with no recorded end has no length, and a start before the request is skew.
    expect(measureRunDelay(run("a", "failed", [5, 3, null]), ms(20)!)).toEqual({
      requestToStartMs: null,
      executionMs: null,
    });
  });

  it("shows a queue building up", () => {
    expect(
      measureWorkQueue(
        [
          run("a", "running", [0, 1, null]),
          run("b", "queued", [2, null, null], 1),
          run("c", "queued", [5, null, null], 2),
        ],
        ms(12)!,
      ),
    ).toEqual({ active: 1, queued: 2, oldestQueuedMs: 10 * minute, lastPosition: 2 });
    expect(measureWorkQueue([], ms(12)!)).toMatchObject({ queued: 0, oldestQueuedMs: null });
  });

  it("rates only completed and failed runs in the window, by when they ended", () => {
    const measured = rates(
      [
        run("a", "completed", [0, 1, 16]),
        run("b", "failed", [0, 1, 17]),
        run("c", "failed", [0, 1, 9]),
        run("d", "cancelled", [0, 16, 18]),
        run("e", "interrupted", [0, 1, 18]),
        run("f", "running", [0, 19, null]),
      ],
      20,
    );
    expect(measured.current).toEqual({
      started: 2,
      completed: 1,
      failed: 1,
      cancelled: 1,
      interrupted: 1,
      rolledBack: 0,
      failureRate: 0.5,
    });
    expect(measured.previous).toMatchObject({ failed: 0, failureRate: null });
    expect(measured.partial).toBe(false);
  });

  it("has no rate without a denominator and no comparison without coverage", () => {
    expect(rates([run("a", "running", [0, 1, null])], 20).current.failureRate).toBeNull();
    expect(rates([run("a", "completed", [0, 1, 19])], 20, false)).toMatchObject({
      previous: null,
      partial: true,
    });
    // The request began inside the previous window, so there is nothing equal to compare with.
    expect(rates([run("a", "running", [0, 1, null])], 7)).toMatchObject({
      previous: null,
      partial: false,
    });
    expect(rates([run("a", "completed", [0, 6, 4])], 20)).toMatchObject({
      excluded: 1,
      partial: true,
    });
    // Once everything has ended the window ends there, not at the time of looking.
    expect(rates([run("a", "completed", [0, 1, 3])], 90)).toMatchObject({
      endMs: ms(3),
      current: { completed: 1 },
    });
  });

  it("counts a run once and leaves out agents that have none", () => {
    const shared = childShell("a", leadId);
    const graph = deriveWorkGraph(
      sources({
        shells: [shared, childShell("b", leadId, { latestRunId: shared.latestRunId })],
        details: new Map([
          [
            leadId,
            projection({ items: [requestItem("lead-run")], subagents: [nativeTask("native")] }),
          ],
        ]),
      }),
    );
    expect(graph.nodes.get("task:native")!.runs).toEqual([]);
    expect(distinctWorkRuns(graph.nodes.values()).map((entry) => entry.runId)).toEqual([
      "a-run",
      "lead-run",
    ]);
  });

  it("ranks overlapping waits and running work apart, and never sums them", () => {
    const live = { latestRunCompletedAt: null };
    const graph = deriveWorkGraph(
      sources({
        shells: [
          childShell("slow", leadId, { ...live, status: "running", latestRunStartedAt: at(2) }),
          childShell("slower", leadId, { ...live, status: "running", latestRunStartedAt: at(1) }),
          childShell("queued", leadId, {
            ...live,
            status: "queued",
            latestRunRequestedAt: at(4),
            latestRunStartedAt: null,
          }),
        ],
      }),
    );
    const keys = ["slow", "slower", "queued"].map(threadWorkKey);
    expect(rankWorkSpans(graph, keys, ms(10)!)).toEqual({
      waits: [{ nodeKey: threadWorkKey("queued"), ms: 6 * minute }],
      running: [
        { nodeKey: threadWorkKey("slower"), ms: 9 * minute },
        { nodeKey: threadWorkKey("slow"), ms: 8 * minute },
      ],
    });
    expect(rankWorkSpans(graph, [leadKey], ms(-5)!)).toEqual({ waits: [], running: [] });
  });

  it("does not read Windows' missing pressure as calm, but keeps its disk pressure", () => {
    const feed = { ...CALM_HOST_PRESSURE, disk: "severe" as const };
    const notMeasured = { kind: "not_measured" };
    expect(readWorkPressure("windows", feed)).toEqual({
      cpu: notMeasured,
      memory: notMeasured,
      io: notMeasured,
      disk: { kind: "measured", level: "severe" },
    });
    expect(readWorkPressure("darwin", feed)).toMatchObject({
      io: notMeasured,
      cpu: { kind: "measured", level: "none" },
    });
    expect(readWorkPressure("linux", null)).toMatchObject({ cpu: { kind: "unknown" } });
  });
});

describe("createWorkResponsiveness", () => {
  /** 100 updates of one stream, of which the last `late` are shown past the deadline. */
  const score = (late: number) => {
    const tracker = createWorkResponsiveness();
    for (let sequence = 1; sequence <= 100; sequence += 1) {
      const receivedAt = sequence * 10_000;
      tracker.received("lead", sequence, receivedAt);
      tracker.reflected("lead", sequence, receivedAt + (sequence > 100 - late ? 2_001 : 2_000));
    }
    return tracker.read();
  };

  it("passes at 99 of 100 within two seconds and fails at 98", () => {
    expect(score(1)).toMatchObject({ measured: 100, onTime: 99, meetsTarget: true });
    expect(score(2)).toMatchObject({ measured: 100, onTime: 98, meetsTarget: false });
  });

  it("counts a deadline missed with no render at all, and clears once it catches up", () => {
    const tracker = createWorkResponsiveness();
    tracker.received("lead", 1, 0);
    expect(tracker.nextDeadlineMs()).toBe(2_000);
    tracker.expire(2_001);
    expect(tracker.read()).toMatchObject({ measured: 1, onTime: 0, delayed: true });
    expect(tracker.nextDeadlineMs()).toBeNull();
    // A later update on time does not undo the miss, and the late render does not count twice.
    tracker.received("lead", 2, 3_000);
    tracker.reflected("lead", 2, 3_500);
    expect(tracker.read()).toMatchObject({ measured: 2, onTime: 1, delayed: false });
  });

  it("records the miss when a frozen page only recovers later", () => {
    const tracker = createWorkResponsiveness();
    tracker.received("lead", 1, 0);
    tracker.reflected("lead", 1, 60_000);
    expect(tracker.read()).toMatchObject({ measured: 1, onTime: 0, delayed: false });
  });

  it("leaves out duplicates and history, and counts interruptions apart", () => {
    const tracker = createWorkResponsiveness();
    tracker.baseline("lead", 40);
    tracker.received("lead", 40, 0);
    tracker.received("lead", 41, 0);
    tracker.received("lead", 41, 10);
    tracker.received("child", 7, 10);
    tracker.interrupt("child");
    tracker.reflected("lead", 41, 100);
    expect(tracker.read()).toEqual({
      measured: 1,
      onTime: 1,
      meetsTarget: null,
      delayed: false,
      interrupted: 1,
    });
  });

  it("keeps a burst bounded without losing its oldest deadline", () => {
    const tracker = createWorkResponsiveness();
    for (let sequence = 1; sequence <= 1_000; sequence += 1) {
      tracker.received("lead", sequence, sequence);
    }
    expect(tracker.nextDeadlineMs()).toBe(2_001);
    tracker.expire(10_000);
    expect(tracker.read()).toMatchObject({ measured: 100, onTime: 0, delayed: true });
  });
});
