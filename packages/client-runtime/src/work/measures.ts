import type { ExecutionEnvironmentPlatform } from "@t3tools/contracts/environment";
import type {
  HostPressure,
  HostPressureKind,
  HostPressureLevel,
} from "@t3tools/contracts/resourceTelemetry";

import { currentWorkRun, type WorkGraph, type WorkNode, type WorkRun } from "./graph.ts";

/** Long enough for a comparison, short enough that a request rarely needs history loaded for it. */
const WORK_WINDOW_MS = 5 * 60_000;

const spanMs = (startMs: number | null, endMs: number | null): number | null =>
  startMs === null || endMs === null || endMs < startMs ? null : endMs - startMs;

/** Null for a missing end, or for one before its start: skewed clocks measure nothing. */
export interface WorkRunDelay {
  readonly requestToStartMs: number | null;
  readonly executionMs: number | null;
}

export const measureRunDelay = (run: WorkRun, nowMs: number): WorkRunDelay => ({
  requestToStartMs: spanMs(run.requestedAtMs, run.startedAtMs),
  executionMs: spanMs(run.startedAtMs, run.endedAtMs ?? (isLiveRun(run) ? nowMs : null)),
});

const LIVE_RUNS: ReadonlySet<WorkRun["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const isLiveRun = (run: WorkRun) => LIVE_RUNS.has(run.status);

/** Each orchestration run once, however many nodes or steps name it. */
export function distinctWorkRuns(nodes: Iterable<WorkNode>): ReadonlyArray<WorkRun> {
  const runs = new Map<string, WorkRun>();
  for (const node of nodes) {
    for (const run of node.runs) {
      const key = JSON.stringify([run.environmentId, run.runId]);
      const held = runs.get(key);
      if (held === undefined || (held.attempts === null && run.attempts !== null)) {
        runs.set(key, run);
      }
    }
  }
  return [...runs.values()];
}

export interface WorkQueueMeasure {
  readonly active: number;
  readonly queued: number;
  readonly oldestQueuedMs: number | null;
  /** The furthest-back position a queued run reports. */
  readonly lastPosition: number | null;
}

export function measureWorkQueue(runs: ReadonlyArray<WorkRun>, nowMs: number): WorkQueueMeasure {
  const queued = runs.filter((run) => run.status === "queued");
  const ages = queued.flatMap((run) => spanMs(run.requestedAtMs, nowMs) ?? []);
  const positions = queued.flatMap((run) => run.queuePosition ?? []);
  return {
    active: runs.filter(isLiveRun).length,
    queued: queued.length,
    oldestQueuedMs: ages.length === 0 ? null : Math.max(...ages),
    lastPosition: positions.length === 0 ? null : Math.max(...positions),
  };
}

export interface WorkWindow {
  readonly started: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly interrupted: number;
  readonly rolledBack: number;
  /** Failed over completed plus failed; null when neither happened, which is not a rate of zero. */
  readonly failureRate: number | null;
}

function windowOf(runs: ReadonlyArray<WorkRun>, startMs: number, endMs: number): WorkWindow {
  const inside = (atMs: number | null) => atMs !== null && atMs > startMs && atMs <= endMs;
  const ended = (status: WorkRun["status"]) =>
    runs.filter((run) => run.status === status && inside(run.endedAtMs)).length;
  const completed = ended("completed");
  const failed = ended("failed");
  return {
    started: runs.filter((run) => inside(run.startedAtMs)).length,
    completed,
    failed,
    cancelled: ended("cancelled"),
    interrupted: ended("interrupted"),
    rolledBack: ended("rolled_back"),
    failureRate: completed + failed === 0 ? null : failed / (completed + failed),
  };
}

export interface WorkRateMeasure {
  readonly windowMs: number;
  readonly endMs: number;
  readonly current: WorkWindow;
  /** Null unless both windows were covered in full, so a partial total never looks like a trend. */
  readonly previous: WorkWindow | null;
  readonly partial: boolean;
  /** Runs left out because their recorded times are impossible or missing. */
  readonly excluded: number;
}

/**
 * Starts, finishes and failures in the last five minutes of the request's run history: up to the
 * latest trustworthy snapshot, or to its end once every run is over.
 */
export function measureWorkRates(input: {
  readonly runs: ReadonlyArray<WorkRun>;
  readonly snapshotMs: number;
  /** Every run of the request is known, not only each agent's latest. */
  readonly complete: boolean;
  /** When the request began; there is nothing of it to compare with before that. */
  readonly requestedAtMs: number | null;
}): WorkRateMeasure {
  const usable = input.runs.filter(
    (run) =>
      run.status !== "unknown" &&
      [
        [run.requestedAtMs, run.startedAtMs],
        [run.startedAtMs, run.endedAtMs],
        [run.requestedAtMs, input.snapshotMs],
      ].every(([from, to]) => from == null || to == null || to >= from),
  );
  const ends = usable.map((run) => run.endedAtMs);
  const lastEndMs = Math.max(...ends.map((endMs) => endMs ?? Infinity));
  const endMs = Number.isFinite(lastEndMs)
    ? Math.min(lastEndMs, input.snapshotMs)
    : input.snapshotMs;
  const startMs = endMs - WORK_WINDOW_MS;
  const previousStartMs = startMs - WORK_WINDOW_MS;
  const complete = input.complete && usable.length === input.runs.length;
  const comparable =
    complete && input.requestedAtMs !== null && input.requestedAtMs <= previousStartMs;
  return {
    windowMs: WORK_WINDOW_MS,
    endMs,
    current: windowOf(usable, startMs, endMs),
    previous: comparable ? windowOf(usable, previousStartMs, startMs) : null,
    partial: !complete,
    excluded: input.runs.length - usable.length,
  };
}

export interface WorkSpan {
  readonly nodeKey: string;
  readonly ms: number;
}

/** The longest first. Rows overlap in time, so they are ranked and never added up. */
export function rankWorkSpans(
  graph: WorkGraph,
  keys: ReadonlyArray<string>,
  nowMs: number,
  limit = 3,
): { readonly waits: ReadonlyArray<WorkSpan>; readonly running: ReadonlyArray<WorkSpan> } {
  const waits: WorkSpan[] = [];
  const running: WorkSpan[] = [];
  for (const nodeKey of keys) {
    const node = graph.nodes.get(nodeKey);
    if (node === undefined) continue;
    const queued = node.phase === "queued" || node.phase === "held";
    const sinceMs = queued ? (currentWorkRun(node)?.requestedAtMs ?? null) : node.startedAtMs;
    const ms = spanMs(sinceMs, nowMs);
    if (ms === null) continue;
    if (queued || node.phase === "waiting" || node.phase === "paused") waits.push({ nodeKey, ms });
    else if (node.phase === "running" || node.phase === "retrying") running.push({ nodeKey, ms });
  }
  const longest = (spans: WorkSpan[]) => spans.sort((a, b) => b.ms - a.ms).slice(0, limit);
  return { waits: longest(waits), running: longest(running) };
}

export type WorkPressure =
  | { readonly kind: "measured"; readonly level: HostPressureLevel }
  /** This OS gives no such reading, so a calm value in the feed means nothing. */
  | { readonly kind: "not_measured" }
  | { readonly kind: "unknown" };

const UNMEASURED: Readonly<
  Record<ExecutionEnvironmentPlatform["os"], ReadonlyArray<HostPressureKind>>
> = {
  windows: ["cpu", "memory", "io"],
  darwin: ["io"],
  linux: [],
  unknown: [],
};

export function readWorkPressure(
  os: ExecutionEnvironmentPlatform["os"] | null,
  pressure: HostPressure | null,
): Readonly<Record<HostPressureKind, WorkPressure>> {
  const read = (kind: HostPressureKind): WorkPressure =>
    os !== null && UNMEASURED[os].includes(kind)
      ? { kind: "not_measured" }
      : os === null || os === "unknown" || pressure === null
        ? { kind: "unknown" }
        : { kind: "measured", level: pressure[kind] };
  return { cpu: read("cpu"), memory: read("memory"), io: read("io"), disk: read("disk") };
}
