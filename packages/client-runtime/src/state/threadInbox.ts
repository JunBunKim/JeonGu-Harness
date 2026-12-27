// oxlint-disable effecttsgo/global-timers -- Shelf placement timers run in web and native clients, outside an Effect runtime.
import * as DateTime from "effect/DateTime";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import {
  activeOrderKeyAt,
  sortActiveThreadsByOrderKey,
  type ActiveOrder,
  toSortableTimestamp,
} from "./threadSort.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return isThreadRunWorking(thread);
}

/** Like `isThreadWorking`, but a pending guest request does not pause the run itself. */
export function isThreadRunWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  if (thread.remoteWorking) return true;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun"
> &
  Partial<
    Pick<EnvironmentThreadShell, "activeOrderKey" | "activeOrderAt" | "archivedAt" | "group">
  >;

const ORDER_CLOCK_SKEW_MS = 60_000;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const inboxKeys = new WeakMap<InboxThreadInput, { at: number | undefined; key: string }>();

function inboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: number): string {
  const cached = inboxKeys.get(thread);
  if (cached !== undefined && cached.at === observedReturnAt) return cached.key;
  const key = computeInboxThreadSortKey(thread, observedReturnAt);
  inboxKeys.set(thread, { at: observedReturnAt, key });
  return key;
}

function computeInboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: number): string {
  const returnedAt = Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
  );
  // The tracker drops an observed return when it sees a later move, so one still here is newer
  // than the move. Comparing it to the stamp would mix two clocks.
  return (
    (observedReturnAt === undefined ? arrangedInboxKey(thread, returnedAt) : null) ??
    activeOrderKeyAt(Math.max(returnedAt, observedReturnAt ?? 0))
  );
}

function arrangedInboxKey(thread: InboxThreadInput, returnedAt: number): string | null {
  const orderedAt = toSortableTimestamp(thread.activeOrderAt ?? undefined);
  // No stamp: saved before Working allowed moves, or by a server too old to stamp. Sort by return.
  if (thread.activeOrderKey == null || orderedAt === null || returnedAt > orderedAt) return null;
  // A midpoint above the first row can sort years into the future. A later return must beat it.
  // The margin keeps a drop above a fresh return in place when the two servers' clocks differ.
  const top = activeOrderKeyAt(orderedAt + ORDER_CLOCK_SKEW_MS);
  return thread.activeOrderKey < top ? top : thread.activeOrderKey;
}

/** Active order with the Working section on: a thread goes to the top when it returns. */
export function inboxActiveOrder<T extends InboxThreadInput>(
  observedReturnAt?: (thread: T) => number | undefined,
): ActiveOrder<T> {
  return {
    key: (thread) => inboxThreadSortKey(thread, observedReturnAt?.(thread)),
    arrangedKey: arrangedInboxKey,
    originAt: inboxOriginAt,
  };
}

// The run a group's first thread last returned from before the group formed, by thread and
// formation time. One entry per group seen, so it stays small.
const originReturns = new Map<string, number>();

// The shell keeps only the latest run, so a run after the group formed hides the earlier return.
// This client then uses the return it saw before. A client that never saw it uses the formation
// time: the latest place the thread could have had, and exact when it opened the child mid-run.
function inboxOriginAt(thread: InboxThreadInput, formedAt: number): number {
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  const key = `${thread.environmentId}:${thread.id}:${formedAt}`;
  if (requestedAt > formedAt || completedAt > formedAt) return originReturns.get(key) ?? formedAt;
  const returnedAt = requestedAt > completedAt ? requestedAt : completedAt;
  if (formedAt !== Number.POSITIVE_INFINITY) originReturns.set(key, returnedAt);
  return returnedAt;
}

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => number | undefined,
  context?: readonly T[],
): T[] {
  return sortActiveThreadsByOrderKey(threads, inboxActiveOrder(observedReturnAt), context);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

function threadSentAt(thread: WorkingSortInput): number {
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(
      (thread.latestUserAuthoredMessageAt === undefined
        ? thread.latestRun?.requestedAt
        : thread.latestUserAuthoredMessageAt) ?? undefined,
    ) ?? 0,
  );
}

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  return sortNewestFirst(threads, new Map(threads.map((thread) => [thread, threadSentAt(thread)])));
}

type ActivityThreadInput = WorkingSortInput &
  Pick<EnvironmentThreadShell, "hasPendingApprovals" | "pendingUserInputAt" | "unsettledAt"> & {
    readonly source?: Pick<
      EnvironmentThreadShell["source"],
      "pendingRuntimeRequest" | "latestRunCompletedAt"
    >;
  };

/** When the thread asked its open question or approval, or 0 when the shell has no time for it. */
function threadRequestAt(thread: ActivityThreadInput): number {
  const request = thread.source?.pendingRuntimeRequest;
  return Math.max(
    toSortableTimestamp(thread.pendingUserInputAt ?? undefined) ?? 0,
    thread.hasPendingApprovals && request ? DateTime.toEpochMillis(request.createdAt) : 0,
  );
}

// Shells are immutable, so an unchanged row keeps its time while others stream updates.
const eventTimes = new WeakMap<ActivityThreadInput, number>();

/** The newest send, finish, failure, request, creation or reopening the shell has a time for. */
function threadEventAt(thread: ActivityThreadInput): number {
  const cached = eventTimes.get(thread);
  if (cached !== undefined) return cached;
  // Older servers omit the finish time, and the shell fills in `updatedAt`, which renames move.
  const finishedAt =
    thread.source !== undefined && thread.source.latestRunCompletedAt === undefined
      ? null
      : thread.latestRun?.completedAt;
  const eventAt = Math.max(
    threadSentAt(thread),
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(finishedAt ?? undefined) ?? 0,
    threadRequestAt(thread),
  );
  eventTimes.set(thread, eventAt);
  return eventAt;
}

/** Newest activity first; `activityAt` comes from an inbox tracker's observation. */
export function sortThreadsByActivity<T extends ThreadKeyInput>(
  threads: readonly T[],
  activityAt: (thread: T) => number,
): T[] {
  return sortNewestFirst(threads, new Map(threads.map((thread) => [thread, activityAt(thread)])));
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  ActivityThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "pendingGuestMessageCount"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
interface InboxTrackState {
  working: boolean;
  pending: { deadline: number; completedAt: number | null } | null;
  hasPlacement: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  settledOverride: string | null;
  settledAt: string | null;
  snoozedAt: string | null;
  snoozedUntil: string | null;
  activeOrderKey: string | null;
  endedAtIso: string | null;
  endedAt: number | null;
  orderedAt: string | null;
  /** Newest activity seen: it outlives an answered request and the finish a new run replaces. */
  activity: ThreadActivity;
  epoch: number;
}

// A move is stamped on the server. Only untimestamped returns use observation order instead.
type ThreadActivity = { at: number; eventAt: number; liveAfterMove: boolean };

export interface InboxObservation {
  readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
  readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
  readonly activityAt: (thread: ActivityThreadInput) => number;
  readonly orderKey: (thread: ActivityThreadInput & InboxThreadInput) => string;
}

function activityOrderKey(thread: ActivityThreadInput & InboxThreadInput, seen?: ThreadActivity) {
  const eventAt = Math.max(threadEventAt(thread), seen?.eventAt ?? 0);
  const moved = seen?.liveAfterMove ? null : arrangedInboxKey(thread, eventAt);
  return moved ?? activeOrderKeyAt(Math.max(eventAt, seen?.at ?? 0));
}

const EMPTY_INBOX_RETURNS: ReadonlyMap<string, number> = new Map();

export function createInboxReturnTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<string, InboxTrackState>();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let observeEpoch = 0;
  let lastObservedWorking: ReadonlyMap<string, boolean> | null = null;
  let lastObservedReturns: ReadonlyMap<string, number> | null = null;
  let lastObservedActivity: ReadonlyMap<string, ThreadActivity> | null = null;
  let lastObserved: InboxObservation | null = null;
  const now = () => {
    // oxlint-disable-next-line effecttsgo/global-date -- The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (knownNext?: number) => {
    let next = knownNext;
    if (next === undefined) {
      next = Infinity;
      for (const state of states.values()) {
        if (state.pending !== null && state.pending.deadline < next) next = state.pending.deadline;
      }
    }
    if (next === Infinity) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const at = now();
        for (const [key, state] of states) {
          if (state.pending !== null && state.pending.deadline <= at) {
            state.working = false;
            const returnTime = state.pending.completedAt ?? at;
            returns.set(key, returnTime);
            state.activity = {
              ...state.activity,
              at: Math.max(state.activity.at, returnTime),
              liveAfterMove: state.activity.liveAfterMove || state.pending.completedAt === null,
            };
            state.pending = null;
          }
        }
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        lastObservedActivity = null;
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): InboxObservation {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        returns.clear();
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        lastObservedActivity = null;
        return {
          isWorking: isThreadWorking,
          returnedAt: () => undefined,
          activityAt: threadEventAt,
          orderKey: activityOrderKey,
        };
      }
      observeEpoch += 1;
      const epoch = observeEpoch;
      const initialStateCount = states.size;
      let seenExisting = 0;
      let sawDuplicate = false;
      let workingChanged = false;
      let returnsChanged = false;
      let activityChanged = false;
      let nextDeadline = Infinity;
      const at = now();
      let observedAt: string | undefined;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        const key = keyOf(thread);
        const previous = states.get(key);
        if (previous !== undefined) {
          if (previous.epoch === epoch) sawDuplicate = true;
          else seenExisting += 1;
        }
        const actual = isThreadWorking(thread);
        const hasPlacement = actual || previous?.working === true;
        const archivedAt = hasPlacement ? (thread.archivedAt ?? null) : null;
        const deletedAt = hasPlacement ? (thread.deletedAt ?? null) : null;
        const pinnedAt = hasPlacement ? (thread.pinnedAt ?? null) : null;
        const settledOverride = hasPlacement ? (thread.settledOverride ?? null) : null;
        const settledAt = hasPlacement ? (thread.settledAt ?? null) : null;
        const snoozedAt = hasPlacement ? (thread.snoozedAt ?? null) : null;
        const snoozedUntil = hasPlacement ? (thread.snoozedUntil ?? null) : null;
        const activeOrderKey = hasPlacement ? (thread.activeOrderKey ?? null) : null;
        const completedAtIso = thread.latestRun?.completedAt ?? null;
        const endedAt =
          previous !== undefined && previous.endedAtIso === completedAtIso
            ? previous.endedAt
            : toSortableTimestamp(completedAtIso ?? undefined);
        let pending: { deadline: number; completedAt: number | null } | null = null;
        let completedAt: number | null = null;
        if (!actual && previous?.working) {
          // Use the same completion time before and after reload. The grace delays display only.
          // Background work can return without a new completion, so keep its observed return time.
          completedAt =
            endedAt !== previous.endedAt ? endedAt : (previous.pending?.completedAt ?? null);
          const actionable =
            thread.hasPendingApprovals ||
            thread.hasPendingUserInput ||
            thread.pendingSubagentRequest != null ||
            (thread.pendingGuestMessageCount ?? 0) > 0 ||
            (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
            thread.runtime?.lastError != null ||
            thread.latestRun?.status === "failed";
          const moved =
            !previous.hasPlacement ||
            previous.archivedAt !== archivedAt ||
            previous.deletedAt !== deletedAt ||
            previous.pinnedAt !== pinnedAt ||
            previous.settledOverride !== settledOverride ||
            previous.settledAt !== settledAt ||
            previous.snoozedAt !== snoozedAt ||
            previous.snoozedUntil !== snoozedUntil ||
            previous.activeOrderKey !== activeOrderKey;
          const excluded =
            thread.archivedAt != null ||
            thread.deletedAt != null ||
            thread.pinnedAt != null ||
            thread.settledOverride === "settled" ||
            effectiveSnoozed(thread, {
              // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
              now: (observedAt ??= new Date(at).toISOString()),
            });
          // A run end already seen while the thread kept working (background subagents) is not stale.
          const endedLongAgo =
            endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous.endedAt !== endedAt;
          if (!actionable && !moved && !excluded && !endedLongAgo) {
            pending = {
              deadline: previous.pending?.deadline ?? at + WORKING_EXIT_GRACE_MS,
              completedAt,
            };
          }
        }
        const working = actual || (pending !== null && pending.deadline > at);
        const seen = previous?.activity;
        const eventAt = Math.max(seen?.eventAt ?? 0, threadEventAt(thread));
        let activityAt = Math.max(seen?.at ?? 0, eventAt);
        let liveAfterMove = seen?.liveAfterMove ?? false;
        if (previous?.working && !working) {
          const returnTime = completedAt ?? at;
          if (completedAt === null && !threadRequestAt(thread)) {
            activityAt = Math.max(activityAt, at);
            liveAfterMove = true;
          }
          if (returns.get(key) !== returnTime) {
            returns.set(key, returnTime);
            returnsChanged = true;
          }
        }
        // A move seen after the return replaces it, whatever the client and server clocks say.
        const orderedAt = thread.activeOrderAt ?? null;
        if (previous !== undefined && previous.orderedAt !== orderedAt) {
          if (returns.delete(key)) returnsChanged = true;
          liveAfterMove = false;
        }
        const activity =
          seen?.at === activityAt &&
          seen.eventAt === eventAt &&
          seen.liveAfterMove === liveAfterMove
            ? seen
            : { at: activityAt, eventAt, liveAfterMove };
        if (seen !== activity) activityChanged = true;
        const nextPending = working ? pending : null;
        if (nextPending !== null && nextPending.deadline < nextDeadline) {
          nextDeadline = nextPending.deadline;
        }
        if (previous === undefined) {
          workingChanged = true;
          states.set(key, {
            working,
            pending: nextPending,
            hasPlacement,
            archivedAt,
            deletedAt,
            pinnedAt,
            settledOverride,
            settledAt,
            snoozedAt,
            snoozedUntil,
            activeOrderKey,
            endedAtIso: completedAtIso,
            endedAt,
            orderedAt,
            activity,
            epoch,
          });
        } else {
          if (previous.working !== working) workingChanged = true;
          previous.working = working;
          previous.pending = nextPending;
          previous.hasPlacement = hasPlacement;
          previous.archivedAt = archivedAt;
          previous.deletedAt = deletedAt;
          previous.pinnedAt = pinnedAt;
          previous.settledOverride = settledOverride;
          previous.settledAt = settledAt;
          previous.snoozedAt = snoozedAt;
          previous.snoozedUntil = snoozedUntil;
          previous.activeOrderKey = activeOrderKey;
          previous.endedAtIso = completedAtIso;
          previous.endedAt = endedAt;
          previous.orderedAt = orderedAt;
          previous.activity = activity;
          previous.epoch = epoch;
        }
      }
      if (seenExisting < initialStateCount) {
        for (const [key, state] of states) {
          if (state.epoch !== epoch) {
            states.delete(key);
            workingChanged = true;
            activityChanged = true;
            if (returns.delete(key)) returnsChanged = true;
          }
        }
      }
      schedule(sawDuplicate ? undefined : nextDeadline);
      if (lastObserved !== null && !workingChanged && !returnsChanged && !activityChanged) {
        return lastObserved;
      }
      const observedWorking =
        lastObservedWorking !== null && !workingChanged
          ? lastObservedWorking
          : (() => {
              const map = new Map<string, boolean>();
              for (const [key, state] of states) map.set(key, state.working);
              return map;
            })();
      const observedReturns =
        lastObservedReturns !== null && !returnsChanged
          ? lastObservedReturns
          : returns.size === 0
            ? EMPTY_INBOX_RETURNS
            : new Map(returns);
      const observedActivity =
        lastObservedActivity !== null && !activityChanged
          ? lastObservedActivity
          : new Map(Array.from(states, ([key, state]) => [key, state.activity]));
      lastObservedWorking = observedWorking;
      lastObservedReturns = observedReturns;
      lastObservedActivity = observedActivity;
      lastObserved = {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorking(thread),
        returnedAt: (thread) => observedReturns.get(keyOf(thread)),
        activityAt: (thread) =>
          Math.max(threadEventAt(thread), observedActivity.get(keyOf(thread))?.at ?? 0),
        orderKey: (thread) => activityOrderKey(thread, observedActivity.get(keyOf(thread))),
      };
      return lastObserved;
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
    returnedAt: (thread: ThreadKeyInput) => returns.get(keyOf(thread)),
    activityAt: (thread: ActivityThreadInput) =>
      Math.max(threadEventAt(thread), states.get(keyOf(thread))?.activity.at ?? 0),
    orderKey: (thread: ActivityThreadInput & InboxThreadInput) =>
      activityOrderKey(thread, states.get(keyOf(thread))?.activity),
  };
}
