import { NodeId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  nextWorkNotices,
  NO_WORK_NOTICES,
  readingChangesAtMs,
  readWork,
  summarizeWorkCoverage,
  type WorkCoverage,
  type WorkMonitorEntry,
  type WorkOutputWatch,
} from "./monitor.ts";
import { observeThreadWork } from "./threadWork.ts";
import {
  at,
  attempt,
  commandItem,
  editItem,
  leadId,
  minute,
  nativeTask,
  projection,
  requestItem,
  run,
  startMs,
} from "./workTestFixtures.ts";

const watched = (thread: OrchestrationV2ThreadProjection, current = true): WorkCoverage => ({
  kind: "watched",
  current,
  observation: observeThreadWork(thread),
});
const readAt = (coverage: WorkCoverage, minutes: number, output?: WorkOutputWatch) =>
  readWork(coverage, { hostNowMs: startMs + minutes * minute, output: output ?? null });
const lead = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
) => projection({ items: [requestItem("lead-run"), ...items], ...overrides });
const lastEdit = lead([editItem("lead-run", "edit", 2)]);

describe("readWork", () => {
  it("raises quiet work at exactly 15 minutes and at once when reopened after 40", () => {
    const quiet = watched(lastEdit);
    const sinceMs = startMs + 2 * minute;
    expect(readAt(quiet, 16.99)).toEqual({ kind: "recent", sinceMs });
    expect(readingChangesAtMs(readAt(quiet, 16.99))).toBe(startMs + 17 * minute);
    expect(readAt(quiet, 17)).toEqual({ kind: "quiet", sinceMs });
    // The first look comes 40 minutes in: the record already establishes the age.
    expect(readAt(quiet, 42)).toEqual({ kind: "quiet", sinceMs });
    const progressed = watched(
      lead([editItem("lead-run", "edit", 2), editItem("lead-run", "edit-2", 30)]),
    );
    expect(readAt(progressed, 42)).toEqual({ kind: "recent", sinceMs: startMs + 30 * minute });
  });

  it("is not reset by an unrelated thread change, a replay or another run's row", () => {
    const touched = {
      ...lastEdit,
      updatedAt: at(40),
      thread: { ...lastEdit.thread, updatedAt: at(40) },
      turnItems: [...lastEdit.turnItems, { ...editItem("other-run", "late", 39) }],
    };
    expect(readAt(watched(touched), 42)).toMatchObject({ kind: "quiet" });
    expect(readAt(watched(structuredClone(lastEdit)), 42)).toMatchObject({ kind: "quiet" });
  });

  it("restarts the clock on entry into running, not on the old attempt's last row", () => {
    const retried = lead([editItem("lead-run", "edit", 2)], {
      attempts: [
        attempt("lead-run", 1, { status: "failed", completedAt: at(3) }),
        attempt("lead-run", 2, { startedAt: at(38) }),
      ],
      runs: [run("lead-run", { activeAttemptId: attempt("lead-run", 2).id })],
    });
    expect(readAt(watched(retried), 42)).toEqual({
      kind: "recent",
      sinceMs: startMs + 38 * minute,
    });
  });

  it("does not read a wait, a queue, a pause or an end as silence", () => {
    const blocked = lead([editItem("lead-run", "edit", 2)], {
      nodes: [
        {
          id: NodeId.make("ask"),
          threadId: leadId,
          runId: RunId.make("lead-run"),
          parentNodeId: null,
          rootNodeId: NodeId.make("ask"),
          kind: "user_input_request",
          status: "waiting",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: RuntimeRequestId.make("request"),
          checkpointScopeId: null,
          startedAt: at(2),
          completedAt: null,
        },
      ],
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("request"),
          nodeId: NodeId.make("ask"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "session" as never },
          createdAt: at(2),
          resolvedAt: null,
        },
      ],
    });
    const childTask: OrchestrationV2TurnItem = {
      ...editItem("lead-run", "child", 2),
      type: "subagent",
      status: "running",
      completedAt: null,
      subagentId: NodeId.make("child-task"),
      origin: "provider_native",
      driver: nativeTask("child-task").driver,
      providerInstanceId: nativeTask("child-task").providerInstanceId,
      childThreadId: null,
      prompt: "child",
      result: null,
    };
    const reasonAt42 = (thread: OrchestrationV2ThreadProjection) => {
      const reading = readAt(watched(thread), 42);
      return reading.kind === "waiting" ? reading.wait.reason : reading.kind;
    };
    const withRun = (overrides: Parameters<typeof run>[1]) =>
      lead([], { runs: [run("lead-run", overrides)] });
    expect(reasonAt42(blocked)).toBe("answer");
    // A lead whose only activity is a recorded wait for a child is not stalled.
    expect(reasonAt42(lead([childTask]))).toBe("agents");
    expect(reasonAt42(lead([childTask, commandItem("lead-run", "command", 3)]))).toBe("command");
    expect(reasonAt42(withRun({ status: "queued", startedAt: null }))).toBe("queue");
    expect(reasonAt42(withRun({ status: "queued", queueHeld: true }))).toBe("held");
    expect(reasonAt42(withRun({ status: "starting" }))).toBe("starting");
    expect(reasonAt42(withRun({ status: "failed", completedAt: at(3) }))).toBe("settled");
    const limited = {
      ...lastEdit,
      thread: {
        ...lastEdit.thread,
        limitRecovery: {
          runId: RunId.make("lead-run"),
          resetAt: "2026-06-20T05:00:00.000Z",
          autoResume: true,
        },
      },
    };
    expect(reasonAt42(limited)).toBe("usage_limit");
  });

  it("waits through a retry delay and counts silence only after it", () => {
    const retry = (retryDelayMs: number | null): WorkCoverage =>
      watched(
        lead([
          {
            ...editItem("lead-run", "error", 2),
            type: "error",
            failure: {
              class: "provider_error",
              message: "Overloaded",
              code: null,
              retryable: true,
            },
            retry: { attempt: 1, maxAttempts: 3, retryDelayMs },
          },
        ]),
      );
    const delayed = retry(20 * minute);
    expect(readAt(delayed, 21)).toMatchObject({ kind: "waiting", wait: { reason: "retry" } });
    expect(readAt(delayed, 36)).toMatchObject({ kind: "recent" });
    expect(readAt(delayed, 37)).toEqual({ kind: "quiet", sinceMs: startMs + 22 * minute });
    expect(readAt(retry(null), 42)).toMatchObject({ kind: "quiet" });
  });

  it("does not call a command quiet unless its open output is", () => {
    const running = watched(lead([commandItem("lead-run", "command", 2)]));
    expect(readAt(running, 10)).toMatchObject({ kind: "command", long: false });
    expect(readAt(running, 42)).toEqual({
      kind: "command",
      sinceMs: startMs + 2 * minute,
      long: true,
    });
    const open = (openedAt: number, outputAt: number | null) => ({
      openedAtMs: startMs + openedAt * minute,
      lastOutputAtMs: outputAt === null ? null : startMs + outputAt * minute,
    });
    // Coverage starts when the row was opened, never when the command did.
    expect(readAt(running, 42, open(30, null))).toMatchObject({ kind: "output" });
    expect(readAt(running, 45, open(30, null))).toMatchObject({ kind: "output_quiet" });
    expect(readAt(running, 45, open(10, 44))).toMatchObject({ kind: "output" });
    const unknownStart = watched(
      lead([commandItem("lead-run", "command", 2, { startedAt: null })]),
    );
    expect(readAt(unknownStart, 42)).toMatchObject({ kind: "uncertain" });
  });

  it("does not let a background server or monitor hide quiet work", () => {
    const server = commandItem("lead-run", "server", 1, {
      nativeItemRef: { driver: "claudeAgent" as never, nativeId: "task-1", strength: "strong" },
    });
    const listed = lead([server, editItem("lead-run", "edit", 2)], {
      providerThreads: [
        { pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }] } as never,
      ],
    });
    expect(readAt(watched(listed), 42)).toMatchObject({ kind: "quiet" });
    const monitor = lead([
      commandItem("lead-run", "watch", 1, { monitor: true }),
      editItem("lead-run", "edit", 2),
    ]);
    expect(readAt(watched(monitor), 42)).toMatchObject({ kind: "quiet" });
  });

  it("claims nothing from a lost stream, a snapshot or a skewed clock", () => {
    expect(readAt(watched(lastEdit, false), 42)).toEqual({
      kind: "uncertain",
      lastTrustedMs: startMs + 2 * minute,
    });
    expect(readAt({ kind: "watched", current: true, observation: null }, 42)).toEqual({
      kind: "uncertain",
      lastTrustedMs: null,
    });
    // The host's clock says the last record has not happened yet.
    expect(readAt(watched(lead([editItem("lead-run", "edit", 60)])), 42)).toMatchObject({
      kind: "uncertain",
    });
    const snapshot: WorkCoverage = { kind: "snapshot", updatedAtMs: startMs };
    expect(readAt(snapshot, 42)).toEqual(snapshot);
  });
});

describe("nextWorkNotices", () => {
  const entry = (coverage: WorkCoverage, minutes: number, nodeKey = "lead"): WorkMonitorEntry => ({
    nodeKey,
    coverage,
    reading: readAt(coverage, minutes),
  });

  it("announces a condition once per attempt, through a disconnect and back", () => {
    const quiet = watched(lastEdit);
    const step = (previous: typeof NO_WORK_NOTICES, ...entries: WorkMonitorEntry[]) =>
      nextWorkNotices(previous, entries);
    const began = (state: typeof NO_WORK_NOTICES) => state.began.map((notice) => notice.kind);

    const first = step(NO_WORK_NOTICES, entry(quiet, 17));
    expect(began(first)).toEqual(["quiet"]);
    const later = step(first, entry(quiet, 18));
    expect(began(later)).toEqual([]);

    const lost = step(later, entry(watched(lastEdit, false), 20));
    expect(began(lost)).toEqual(["uncertain"]);
    expect(lost.notices.map((notice) => notice.kind)).toEqual(["uncertain"]);
    const back = step(lost, entry(quiet, 25));
    expect(began(back)).toEqual([]);
    expect(back.notices.map((notice) => notice.kind)).toEqual(["quiet"]);

    // Real progress ends it, so the next silence is a new condition.
    const progressed = watched(lead([editItem("lead-run", "edit", 26)]));
    const cleared = step(back, entry(progressed, 27));
    expect(cleared.notices).toEqual([]);
    expect(began(step(cleared, entry(progressed, 41)))).toEqual(["quiet"]);

    // A retry is another attempt with its own notice.
    const retried = watched(
      lead([], {
        attempts: [attempt("lead-run", 2, { startedAt: at(20) })],
        runs: [run("lead-run", { activeAttemptId: attempt("lead-run", 2).id })],
      }),
    );
    expect(began(step(first, entry(retried, 40)))).toEqual(["quiet"]);
  });

  it("clears one agent's notice without losing another's", () => {
    const quiet = watched(lastEdit);
    const both = nextWorkNotices(NO_WORK_NOTICES, [entry(quiet, 20, "a"), entry(quiet, 20, "b")]);
    const progressed = watched(lead([editItem("lead-run", "edit", 20)]));
    const one = nextWorkNotices(both, [entry(progressed, 21, "a"), entry(quiet, 21, "b")]);
    expect(one.notices.map((notice) => notice.nodeKey)).toEqual(["b"]);
    expect(one.began).toEqual([]);
  });

  it("counts a busy unopened child as a snapshot, never as watched or quiet", () => {
    const entries = [
      entry(watched(lastEdit), 42, "lead"),
      entry({ kind: "snapshot", updatedAtMs: startMs }, 42, "busy-child"),
      entry({ kind: "unknown" }, 42, "failed-read"),
      entry(watched(lastEdit, false), 42, "lost"),
      entry({ kind: "parent_only" }, 42, "native"),
    ];
    expect(summarizeWorkCoverage(entries)).toEqual({
      known: 5,
      watched: 1,
      snapshots: 1,
      parentOnly: 1,
      unknown: 1,
      quiet: 1,
      updateGaps: 1,
    });
    expect(nextWorkNotices(NO_WORK_NOTICES, entries).notices.map((n) => n.nodeKey)).toEqual([
      "lead",
      "lost",
    ]);
  });
});
