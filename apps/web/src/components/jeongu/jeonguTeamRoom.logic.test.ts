import type {
  WorkflowListByTagResult,
  WorkflowQuestion,
  WorkflowRolloverMarker,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import * as Room from "./jeonguTeamRoom.logic";

const T = (h: string) => `2026-12-20T${h}:00Z`;
const mkRun = (runId: string, h: string, x?: Partial<WorkflowRun>): WorkflowRun => ({
  runId,
  title: runId,
  workflow: "team",
  version: 1,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: T(h),
  updatedAt: T(h),
  endedAt: T(h),
  ...x,
});
const op = (id: string, h: string, status: WorkflowRun["status"], x?: Partial<WorkflowRun>) =>
  mkRun(id, h, { status, endedAt: null, ...x });
const mkQ = (runId: string, name: string, h: string): WorkflowQuestion => ({
  runId,
  name,
  request: { title: `${runId}:${name}`, choices: ["Approve"] },
  askedAt: T(h),
  thread: null,
});
const detailFor = (run: WorkflowRun, extra?: Partial<WorkflowRunDetail>) =>
  new Map<string, WorkflowRunDetail>([
    [run.runId, { run, steps: [], references: [], questions: [], ...extra }],
  ]);

describe("jeonguTeamRoom.logic", () => {
  it("keeps a paused question actionable once and separates holds and ended runs", () => {
    const working = op("work", "01:00", "running");
    const asking = op("ask", "01:01", "waiting");
    const both = op("both", "01:02", "paused");
    const held = op("hold", "01:03", "paused");
    const ended = mkRun("done", "01:04");
    const board = Room.partitionProjectBoardColumns(
      [working, asking, both, held, ended],
      [mkQ("ask", "review", "01:05"), mkQ("both", "q", "01:06"), mkQ("done", "old", "01:00")],
    );
    expect(board.columns).toEqual([
      ["Working", [working]],
      ["Needs You", [asking, both]],
      ["Held", [held]],
    ]);
    expect(board.ended).toEqual([ended]);
  });

  it("rechecks an unlisted hold and clears it even when the run timestamp hasn't advanced", () => {
    const run = op("old", "00:20", "waiting", { updatedAt: T("03:05") });
    const page = { runs: [run], questions: [mkQ("old", "rev", "03:06")], nextCursor: null };
    const runs = Array.from({ length: 500 }, (_, i) => op(String(i), "01:00", "paused"));
    const live = { workflows: [], runs, questions: [] };
    const before = { ...live, unlisted: { runs: 1, questions: 1 } };
    expect(Room.mergeRoomRunsWithLive(page, before, "/").staleRunIds).toEqual([]);
    const after = Room.mergeRoomRunsWithLive(page, live, "/");
    expect(after.staleRunIds).toEqual(["old"]);
    expect(after.questions).toEqual(page.questions);

    const authoritative = detailFor({ ...run, status: "running" });
    const checked = Room.mergeRoomRunsWithLive(page, live, "/", { authoritative });
    expect(checked).toMatchObject({
      staleRunIds: [],
      questions: [],
      runs: [{ status: "running" }],
    });
    const paused = detailFor({ ...run, status: "paused" });
    const resumed = Room.mergeRoomRunsWithLive(page, live, "/", { authoritative: paused });
    expect(resumed).toMatchObject({ staleRunIds: ["old"], runs: [], questions: [] });
    const older = detailFor({ ...run, status: "running", updatedAt: T("03:04") });
    const fresh = Room.mergeRoomRunsWithLive(page, live, "/", { authoritative: older });
    expect(fresh.questions).toEqual(page.questions);
    expect(fresh.staleRunIds).toEqual(["old"]);
  });

  it("keeps answers on timestamp ties, including partial answers and later live updates", () => {
    const run = op("r1", "01:00", "waiting", { tags: ["room:/"] });
    const q1 = mkQ("r1", "first", "01:04");
    const page = { runs: [run], questions: [q1, mkQ("r1", "q", "01:05")], nextCursor: null };
    const live = { workflows: [], runs: [run], questions: [] };
    const authoritative = detailFor(run, { questions: [q1] });
    const mAns = Room.mergeRoomRunsWithLive(page, live, "/");
    expect(mAns.questions).toEqual([]);
    const omitted = { ...live, runs: [mkRun("other", "01:02")] };
    const before = { ...omitted, unlisted: { runs: 1, questions: 1 } };
    const partial = Room.mergeRoomRunsWithLive(page, before, "/", { authoritative });
    expect(partial.questions).toEqual([q1]);
    const answered = Room.mergeRoomRunsWithLive(page, omitted, "/", { authoritative });
    expect(answered).toMatchObject({ staleRunIds: ["r1"], questions: [] });
    expect(Room.mergeRoomRunsWithLive(page, live, "/", { authoritative }).questions).toEqual([]);
    const legacy = detailFor(run, { questions: undefined });
    const fallback = Room.mergeRoomRunsWithLive(page, null, "/", { authoritative: legacy });
    expect(fallback.questions).toEqual(page.questions);
  });

  it("restores progress from a rechecked run, preferring running work over newer steps", () => {
    const run = op("old", "00:20", "running", { tags: ["room:/"] });
    const step: WorkflowStep = {
      name: "review",
      kind: "agent",
      status: "running",
      startedAt: T("00:21"),
      attempts: 1,
      detail: null,
      threadId: null,
      environmentId: null,
      result: null,
      said: null,
      endedAt: null,
    };
    const authoritative = detailFor(run, {
      steps: [
        step,
        { ...step, name: "build", status: "completed", startedAt: T("00:22"), endedAt: T("00:23") },
        { ...step, name: "test", status: "failed", startedAt: T("00:23"), endedAt: T("00:24") },
        { ...step, name: "pool", kind: "queue", startedAt: T("00:24") },
      ],
    });
    const merged = Room.mergeRoomRunsWithLive(null, null, "/", { authoritative });
    expect(merged.runs[0]?.progress).toEqual({
      done: 1,
      failed: 1,
      step: { name: "review", kind: "agent", status: "running", startedAt: T("00:21") },
    });
  });

  it("reconciles freshness, authoritative status, unlisted holds, and timeline rollovers", () => {
    const tag = Room.roomTagForWorkspace("C:\\Work\\IG\\");
    const page = {
      runs: [op("r1", "01:00", "waiting"), op("r0", "00:30", "paused"), mkRun("r-done", "00:10")],
      questions: [mkQ("r1", "rev", "01:01"), mkQ("r0", "old", "00:31")],
      nextCursor: "r0",
    };
    const live: WorkflowRunsSnapshot = {
      workflows: [],
      runs: [
        op("r1", "01:00", "running", { updatedAt: T("01:02"), tags: [tag] }),
        op("r-sleep", "01:30", "waiting", { resumesAt: T("03:00"), tags: [tag] }),
        op("r2", "02:00", "waiting", { tags: [tag] }),
        mkRun("other", "03:00", { tags: ["room:/other"] }),
      ],
      questions: [mkQ("r2", "rev2", "02:01"), mkQ("other", "x", "03:01")],
    };
    const cols = (m: ReturnType<typeof Room.mergeRoomRunsWithLive>) =>
      Room.partitionRoomBoardColumns(m.runs, m.questions).map(([k, xs]) => [
        k,
        xs.map((r) => r.runId),
      ]);
    const m0 = Room.mergeRoomRunsWithLive(page, live, "c:/work/ig");
    expect(m0.staleRunIds).toEqual(["r0"]);
    expect(m0.questions.map((q) => q.runId)).toEqual(["r2"]);
    expect(Room.summarizeRoomHolds(m0.runs, m0.questions)).toMatchObject({
      waitingCount: 1,
      pausedRuns: [],
      firstActionRunId: "r2",
    });
    expect(cols(m0)).toEqual([
      ["Needs You", ["r2"]],
      ["Working", ["r-sleep", "r1"]],
      ["Ended", ["r-done"]],
    ]);
    const auth = detailFor(mkRun("r0", "02:30", { startedAt: T("00:30"), status: "cancelled" }));
    const mAuth = Room.mergeRoomRunsWithLive(page, live, "c:/work/ig", { authoritative: auth });
    expect(mAuth.staleRunIds).toEqual([]);
    expect(cols(mAuth)).toEqual([
      ["Needs You", ["r2"]],
      ["Working", ["r-sleep", "r1"]],
      ["Ended", ["r0", "r-done"]],
    ]);
    const newerPage = {
      runs: [
        op("r1", "01:00", "waiting", { updatedAt: T("03:05") }),
        op("r-new", "03:06", "waiting"),
      ],
      questions: [mkQ("r1", "q-new", "03:05"), mkQ("r-new", "q-fresh", "03:06")],
      nextCursor: null,
    };
    const mFresh = Room.mergeRoomRunsWithLive(newerPage, live, "c:/work/ig");
    expect(mFresh.questions.map((q) => q.runId)).toEqual(["r2", "r1", "r-new"]);
    const liveU: WorkflowRunsSnapshot = { ...live, unlisted: { runs: 1, questions: 1 } };
    const snap = (p: WorkflowListByTagResult, opts?: Room.MergeRoomRunsOptions) => {
      const m = Room.mergeRoomRunsWithLive(p, liveU, "c:/work/ig", opts);
      return [m.questions.map((q) => q.runId), cols(m)[0]?.[1], m.staleRunIds];
    };
    expect(snap(page)).toEqual([["r0", "r2"], ["r2", "r0"], []]);
    expect(snap(page, { retiredLiveIds: new Set(["r0"]) })).toEqual([["r2"], ["r2"], ["r0"]]);
    const newerRet = {
      runs: [op("r-top", "00:20", "waiting", { updatedAt: T("03:05") })],
      questions: [mkQ("r-top", "rev", "03:06")],
      nextCursor: null,
    };
    expect(snap(newerRet)).toEqual([["r2", "r-top"], ["r2", "r-top"], []]);
    const retiredLiveIds = new Set(["r-top"]);
    expect(snap(newerRet, { retiredLiveIds })).toEqual([["r2"], ["r2"], ["r-top"]]);
    const authoritative = detailFor(op("r-top", "00:20", "running", { updatedAt: T("03:05") }));
    expect(snap(newerRet, { retiredLiveIds, authoritative })).toEqual([["r2"], ["r2"], []]);
    const mEmpty = Room.mergeRoomRunsWithLive(
      {
        runs: [op("r0", "00:30", "paused")],
        questions: [mkQ("r0", "q", "00:31")],
        nextCursor: null,
      },
      { workflows: [], runs: [], questions: [] },
      "c:/work/ig",
    );
    expect([mEmpty.staleRunIds, mEmpty.questions.length]).toEqual([["r0"], 0]);
    const mkM = (runId: string, epoch: number, h: string): WorkflowRolloverMarker => ({
      runId,
      threadId: "t1",
      epoch,
      triggerTokens: 280_000,
      thresholdTokens: 250_000,
      createdAt: T(h),
    });
    const p1 = Room.buildRoomTimeline(
      [mkRun("r2", "03:00")],
      [mkM("r2", 2, "02:00"), mkM("r1", 2, "02:00")],
    );
    const p2 = Room.buildRoomTimeline(
      [mkRun("r1", "01:00")],
      [mkM("r1", 2, "02:00"), mkM("r1", 1, "00:30")],
      new Set(p1.map((i) => i.key)),
    );
    const shape = (xs: ReadonlyArray<Room.RoomTimelineItem>) =>
      xs.map((i) => (i.kind === "run" ? [i.kind, i.run.runId] : [i.kind, i.marker.epoch]));
    expect(shape(p1)).toEqual([
      ["run", "r2"],
      ["rollover", 2],
    ]);
    expect(shape(p2)).toEqual([
      ["run", "r1"],
      ["rollover", 1],
    ]);
  });
});
