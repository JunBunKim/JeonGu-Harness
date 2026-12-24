import { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createRunDiagnosticsLookup,
  type RunDiagnosticsAvailability,
  type RunDiagnosticsLookupClient,
  type RunDiagnosticsPage,
  type RunDiagnosticsReply,
  type RunDiagnosticsTarget,
} from "./runDiagnostics.ts";
import { environmentId, startMs } from "./workTestFixtures.ts";

const target = (attempt: number): RunDiagnosticsTarget => ({
  kind: "attempt",
  environmentId,
  threadId: ThreadId.make("child"),
  runId: RunId.make("run"),
  attemptId: RunAttemptId.make(`attempt-${attempt}`),
});
const page = (
  of: RunDiagnosticsTarget,
  recordId: string,
  earlierCursor: string | null = null,
): RunDiagnosticsPage => ({
  target: of,
  checkedAtMs: startMs,
  state: "failed",
  failureClass: null,
  records: [
    {
      id: recordId,
      attemptId: null,
      operation: "run-attempt.updated",
      recordedState: "failed",
      write: "committed",
      atMs: startMs,
      durationMs: 18,
      trace: null,
    },
  ],
  coverage: "complete",
  coverageReason: null,
  truncated: false,
  earlierCursor,
});

/** A server whose replies the test releases by hand, so a late one can arrive after a change. */
function setup(availability: RunDiagnosticsAvailability = "ready") {
  const requests: Array<{
    readonly target: RunDiagnosticsTarget;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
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
          reply: resolve,
          fail: () => reject(new Error("socket closed")),
        });
      }),
  };
  return { lookup: createRunDiagnosticsLookup(client), requests };
}

describe("createRunDiagnosticsLookup", () => {
  it("sends nothing until asked, one request per ask, and none when it is not offered", async () => {
    const { lookup, requests } = setup();
    lookup.subscribe(() => {});
    await lookup.loadEarlier();
    lookup.clear();
    expect(requests).toEqual([]);

    const checking = lookup.check(target(1));
    expect(lookup.getSnapshot().kind).toBe("loading");
    requests[0]!.fail();
    await checking;
    // A failed lookup says so and is not retried.
    expect(lookup.getSnapshot().kind).toBe("unavailable");
    expect(requests).toHaveLength(1);

    for (const availability of ["hidden", "upgrade_required"] as const) {
      const closed = setup(availability);
      await closed.lookup.check(target(1));
      expect(closed.requests).toEqual([]);
      expect(closed.lookup.getSnapshot().kind).toBe(
        availability === "hidden" ? "idle" : "upgrade_required",
      );
    }
  });

  it("never shows a late reply under a newer selection or after the context changed", async () => {
    const { lookup, requests } = setup();
    const first = lookup.check(target(1));
    const second = lookup.check(target(2));
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[1]!.reply({ kind: "page", page: page(target(2), "second") });
    await second;
    requests[0]!.reply({ kind: "page", page: page(target(1), "first") });
    await first;
    expect(lookup.getSnapshot()).toMatchObject({ page: { records: [{ id: "second" }] } });

    const third = lookup.check(target(1));
    lookup.clear();
    expect(requests[2]!.signal.aborted).toBe(true);
    requests[2]!.reply({ kind: "page", page: page(target(1), "third") });
    await third;
    expect(lookup.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("rejects a reply about another attempt", async () => {
    const { lookup, requests } = setup();
    const checking = lookup.check(target(1));
    requests[0]!.reply({ kind: "page", page: page(target(2), "other") });
    await checking;
    expect(lookup.getSnapshot()).toMatchObject({ kind: "unavailable" });
  });

  it("pages back within the same target and starts over on a refresh", async () => {
    const { lookup, requests } = setup();
    const checking = lookup.check(target(1));
    requests[0]!.reply({ kind: "page", page: page(target(1), "newest", "cursor-1") });
    await checking;
    const earlier = lookup.loadEarlier();
    expect(requests[1]).toMatchObject({ cursor: "cursor-1", target: target(1) });
    requests[1]!.reply({ kind: "page", page: page(target(1), "older") });
    await earlier;
    expect(lookup.getSnapshot()).toMatchObject({
      page: { records: [{ id: "newest" }, { id: "older" }], earlierCursor: null },
    });
    await lookup.loadEarlier();
    expect(requests).toHaveLength(2);

    const refreshing = lookup.check(target(1));
    expect(requests[2]!.cursor).toBeUndefined();
    requests[2]!.reply({ kind: "disconnected" });
    await refreshing;
    expect(lookup.getSnapshot()).toMatchObject({ kind: "disconnected" });
  });
});
