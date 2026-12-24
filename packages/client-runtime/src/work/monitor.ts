import type { WorkObservation, WorkWait } from "./threadWork.ts";

/** A conservative reminder. It never proves a hang and never ends work. */
export const QUIET_AFTER_MS = 15 * 60_000;
/** A record stamped further ahead of the host's clock than this cannot be aged. */
const CLOCK_TOLERANCE_MS = 60_000;

/** The output stream the user already has open for the running command. Work never opens one. */
export interface WorkOutputWatch {
  readonly openedAtMs: number;
  /** The last output after the first replay, or null when none has arrived. */
  readonly lastOutputAtMs: number | null;
}

export type WorkCoverage =
  | {
      readonly kind: "watched";
      /** False on an error, a gap, a cached copy or a reconnect: its silence proves nothing. */
      readonly current: boolean;
      readonly observation: WorkObservation | null;
    }
  /** A summary read once. Its time can move for reasons that are not this agent's work. */
  | { readonly kind: "snapshot"; readonly updatedAtMs: number }
  /** Recorded only by its parent, so there is nothing of its own to open or watch. */
  | { readonly kind: "parent_only" }
  | { readonly kind: "unknown" };

export type WorkReading =
  | { readonly kind: "settled" }
  | { readonly kind: "waiting"; readonly wait: WorkWait }
  | { readonly kind: "recent"; readonly sinceMs: number }
  | { readonly kind: "quiet"; readonly sinceMs: number }
  | { readonly kind: "command"; readonly sinceMs: number; readonly long: boolean }
  | { readonly kind: "output"; readonly sinceMs: number }
  | { readonly kind: "output_quiet"; readonly sinceMs: number }
  /** Carries the last trustworthy time and no age: a disconnected minute is not a silent one. */
  | { readonly kind: "uncertain"; readonly lastTrustedMs: number | null }
  | { readonly kind: "snapshot"; readonly updatedAtMs: number }
  | { readonly kind: "parent_only" }
  | { readonly kind: "unknown" };

const isQuietSince = (sinceMs: number, hostNowMs: number) => hostNowMs - sinceMs >= QUIET_AFTER_MS;

/** What can be said about one agent now, by its own host's clock. */
export function readWork(
  coverage: WorkCoverage,
  clock: { readonly hostNowMs: number; readonly output?: WorkOutputWatch | null },
): WorkReading {
  if (coverage.kind !== "watched") return coverage;
  const { observation } = coverage;
  const uncertain = {
    kind: "uncertain",
    lastTrustedMs: observation?.lastChangeMs ?? null,
  } as const;
  if (!coverage.current || observation === null) return uncertain;
  const { hostNowMs, output } = clock;
  const { state } = observation;
  let sinceMs = observation.lastChangeMs;
  switch (state.kind) {
    case "settled":
      return { kind: "settled" };
    case "unknown":
      return uncertain;
    case "waiting": {
      if (state.wait.reason !== "retry") return { kind: "waiting", wait: state.wait };
      // The delay is the wait. Past it the work should be running again, so its silence counts.
      const resumeMs = state.wait.untilMs ?? sinceMs;
      if (resumeMs === null) return uncertain;
      if (hostNowMs < resumeMs) return { kind: "waiting", wait: state.wait };
      sinceMs = resumeMs;
      break;
    }
    case "command": {
      if (state.startedAtMs === null || state.startedAtMs > hostNowMs + CLOCK_TOLERANCE_MS) {
        return uncertain;
      }
      if (!output) {
        return {
          kind: "command",
          sinceMs: state.startedAtMs,
          long: isQuietSince(state.startedAtMs, hostNowMs),
        };
      }
      const seenMs = Math.max(output.openedAtMs, output.lastOutputAtMs ?? -Infinity);
      return { kind: isQuietSince(seenMs, hostNowMs) ? "output_quiet" : "output", sinceMs: seenMs };
    }
    case "active":
      break;
  }
  if (sinceMs === null || sinceMs > hostNowMs + CLOCK_TOLERANCE_MS) return uncertain;
  return { kind: isQuietSince(sinceMs, hostNowMs) ? "quiet" : "recent", sinceMs };
}

/** When the reading next changes with no new record, so one timer can wait for it. */
export function readingChangesAtMs(reading: WorkReading): number | null {
  switch (reading.kind) {
    case "recent":
    case "output":
      return reading.sinceMs + QUIET_AFTER_MS;
    case "command":
      return reading.long ? null : reading.sinceMs + QUIET_AFTER_MS;
    case "waiting":
      return reading.wait.reason === "retry" ? reading.wait.untilMs : null;
    default:
      return null;
  }
}

export type WorkNoticeKind = "quiet" | "command" | "output_quiet" | "uncertain";

export interface WorkNotice {
  /** One per condition and attempt. */
  readonly key: string;
  readonly nodeKey: string;
  readonly kind: WorkNoticeKind;
  readonly sinceMs: number | null;
}

export interface WorkMonitorEntry {
  readonly nodeKey: string;
  readonly coverage: WorkCoverage;
  readonly reading: WorkReading;
}

function noticeOf({ nodeKey, coverage, reading }: WorkMonitorEntry): WorkNotice | null {
  const identity = coverage.kind === "watched" ? (coverage.observation?.identity ?? "") : "";
  const notice = (kind: WorkNoticeKind, sinceMs: number | null) => ({
    key: `${nodeKey}|${identity}|${kind}`,
    nodeKey,
    kind,
    sinceMs,
  });
  switch (reading.kind) {
    case "quiet":
    case "output_quiet":
      return notice(reading.kind, reading.sinceMs);
    case "command":
      return reading.long ? notice("command", reading.sinceMs) : null;
    case "uncertain":
      return notice("uncertain", reading.lastTrustedMs);
    default:
      return null;
  }
}

export interface WorkNoticeState {
  readonly notices: ReadonlyArray<WorkNotice>;
  /** Notice to agent: raised and not cleared by a trustworthy reading, so not announced again. */
  readonly raised: ReadonlyMap<string, string>;
  /** Notices that began with this step. */
  readonly began: ReadonlyArray<WorkNotice>;
}

export const NO_WORK_NOTICES: WorkNoticeState = { notices: [], raised: new Map(), began: [] };

/**
 * Losing the stream freezes what was already raised instead of clearing it: only a current reading
 * of the same agent can say a condition is over, and coming back to it is not news.
 */
export function nextWorkNotices(
  previous: WorkNoticeState,
  entries: ReadonlyArray<WorkMonitorEntry>,
): WorkNoticeState {
  const notices = entries.flatMap((entry) => noticeOf(entry) ?? []);
  const frozen = new Set(
    entries.flatMap(({ nodeKey, reading }) => (reading.kind === "uncertain" ? [nodeKey] : [])),
  );
  const raised = new Map(notices.map((notice) => [notice.key, notice.nodeKey]));
  for (const [key, nodeKey] of previous.raised) if (frozen.has(nodeKey)) raised.set(key, nodeKey);
  const began = notices.filter((notice) => !previous.raised.has(notice.key));
  return { notices, raised, began };
}

export interface WorkCoverageSummary {
  readonly known: number;
  readonly watched: number;
  readonly snapshots: number;
  readonly parentOnly: number;
  readonly unknown: number;
  readonly quiet: number;
  readonly updateGaps: number;
}

/** Monitoring coverage of the known agents. Snapshots are never watched and never quiet. */
export function summarizeWorkCoverage(
  entries: ReadonlyArray<WorkMonitorEntry>,
): WorkCoverageSummary {
  const summary = {
    known: entries.length,
    watched: 0,
    snapshots: 0,
    parentOnly: 0,
    unknown: 0,
    quiet: 0,
    updateGaps: 0,
  };
  for (const { reading } of entries) {
    if (reading.kind === "snapshot") summary.snapshots += 1;
    else if (reading.kind === "parent_only") summary.parentOnly += 1;
    else if (reading.kind === "unknown") summary.unknown += 1;
    else if (reading.kind === "uncertain") summary.updateGaps += 1;
    else {
      summary.watched += 1;
      if (reading.kind === "quiet" || reading.kind === "output_quiet") summary.quiet += 1;
    }
  }
  return summary;
}
