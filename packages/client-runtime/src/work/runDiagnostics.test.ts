import { EventId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createRunDiagnosticsLookup,
  type RunDiagnosticsAvailability,
  type RunDiagnosticsLookupClient,
  type RunDiagnosticsPage,
  type RunDiagnosticsReply,
  type RunDiagnosticsTarget,
} from "./runDiagnostics.ts";
import { at, environmentId } from "./workTestFixtures.ts";

const run = { threadId: ThreadId.make("child"), runId: RunId.make("run") };
const attemptId = (attempt: number) => RunAttemptId.make(`attempt-${attempt}`);
const target = (attempt: number): RunDiagnosticsTarget => ({
  ...run,
  type: "attempt",
  attemptId: attemptId(attempt),
});
const page = (
  attempt: number | null,
  eventId: string,
  nextCursor: string | null = null,
): RunDiagnosticsPage => ({
  ...run,
  type: "run",
  attemptId: attempt === null ? null : attemptId(attempt),
  checkedAt: at(5),
  run: { status: "failed" },
  attempts: [],
  attemptsTruncated: false,
  records: [
    {
      type: "committed",
      eventId: EventId.make(eventId),
      change: "run-attempt.updated",
      attemptId: null,
      status: "failed",
      recordedAt: at(4),
      trace: null,
    },
  ],
  nextCursor,
  coverage: {
    history: nextCursor === null ? "complete" : "more",
    traces: "complete",
    tracesSince: at(0),
    unverifiedWithheld: false,
  },
});

/** A server whose replies the test releases by hand, so a late one can arrive after a change. */
function setup(availability: RunDiagnosticsAvailability = "ready") {
  const requests: Array<{
    readonly target: RunDiagnosticsTarget;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    readonly answer: (result: RunDiagnosticsPage) => void;
    readonly reply: (reply: RunDiagnosticsReply) => void;
    readonly fail: () => void;
  }> = [];
  const client: RunDiagnosticsLookupClient = {
    availability: () => availability,
    lookup: ({ target: of, cursor }, signal) =>
      new Promise((resolve, reject) => {
        requests.push({
          target: of,
          cursor,
          signal,
          answer: (result) => resolve({ kind: "result", result }),
          reply: resolve,
          fail: () => reject(new Error("socket closed")),
        });
      }),
  };
  const lookup = createRunDiagnosticsLookup(client);
  return { lookup, requests, check: (of: RunDiagnosticsTarget) => lookup.check(environmentId, of) };
}

describe("createRunDiagnosticsLookup", () => {
  it("sends nothing until asked, one request per ask, and none when it is not offered", async () => {
    const { lookup, requests, check } = setup();
    lookup.subscribe(() => {});
    await lookup.loadEarlier();
    lookup.clear();
    expect(requests).toEqual([]);

    const checking = check(target(1));
    expect(lookup.getSnapshot().kind).toBe("loading");
    requests[0]!.fail();
    await checking;
    // A failed lookup says so and is not retried.
    expect(lookup.getSnapshot().kind).toBe("unavailable");
    expect(requests).toHaveLength(1);

    for (const availability of ["hidden", "upgrade_required"] as const) {
      const closed = setup(availability);
      await closed.check(target(1));
      expect(closed.requests).toEqual([]);
      expect(closed.lookup.getSnapshot().kind).toBe(
        availability === "hidden" ? "idle" : "upgrade_required",
      );
    }
  });

  it("never shows a late reply under a newer selection or after the context changed", async () => {
    const { lookup, requests, check } = setup();
    const first = check(target(1));
    const second = check(target(2));
    expect(requests[0]!.signal.aborted).toBe(true);
    expect([lookup.isAbout(target(1)), lookup.isAbout(target(2))]).toEqual([false, true]);
    requests[1]!.answer(page(2, "second"));
    await second;
    requests[0]!.answer(page(1, "first"));
    await first;
    expect(lookup.getSnapshot()).toMatchObject({ result: { records: [{ eventId: "second" }] } });

    const third = check(target(1));
    lookup.clear();
    expect(requests[2]!.signal.aborted).toBe(true);
    requests[2]!.answer(page(1, "third"));
    await third;
    expect(lookup.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("rejects a reply about another attempt, the whole run or another run", async () => {
    for (const answer of [
      page(2, "other"),
      page(null, "whole-run"),
      { ...page(1, "other-run"), runId: RunId.make("other") },
    ]) {
      const { lookup, requests, check } = setup();
      const checking = check(target(1));
      requests[0]!.answer(answer);
      await checking;
      expect(lookup.getSnapshot()).toEqual({ kind: "unavailable" });
    }
  });

  it("pages back within the same target and starts over on a refresh", async () => {
    const { lookup, requests, check } = setup();
    const checking = check(target(1));
    requests[0]!.answer(page(1, "newest", "cursor-1"));
    await checking;
    const earlier = lookup.loadEarlier();
    expect(requests[1]).toMatchObject({ cursor: "cursor-1", target: target(1) });
    requests[1]!.answer(page(1, "older"));
    await earlier;
    expect(lookup.getSnapshot()).toMatchObject({
      result: {
        records: [{ eventId: "newest" }, { eventId: "older" }],
        nextCursor: null,
        coverage: { history: "complete" },
      },
    });
    await lookup.loadEarlier();
    expect(requests).toHaveLength(2);

    const refreshing = check(target(1));
    expect(requests[2]!.cursor).toBeUndefined();
    requests[2]!.reply({ kind: "disconnected" });
    await refreshing;
    expect(lookup.getSnapshot()).toEqual({ kind: "disconnected" });
  });
});
