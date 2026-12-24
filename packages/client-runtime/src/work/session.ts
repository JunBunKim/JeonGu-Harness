import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";

import type { ThreadStructure } from "../state/models.ts";
import type { ThreadHistoryMeta } from "../state/threadHistoryMerge.ts";
import type { EnvironmentThreadStatus } from "../state/threadState.ts";
import { workPath, type WorkGraph, type WorkNode } from "./graph.ts";
import {
  nextWorkNotices,
  NO_WORK_NOTICES,
  readingChangesAtMs,
  readWork,
  summarizeWorkCoverage,
  type WorkCoverage,
  type WorkCoverageSummary,
  type WorkMonitorEntry,
  type WorkNotice,
  type WorkNoticeState,
  type WorkReading,
} from "./monitor.ts";
import { summaryWorkRecords, threadWorkRecords, type WorkRecord } from "./records.ts";
import { createWorkResponsiveness, type WorkResponsiveness } from "./responsiveness.ts";
import { agentForks, deriveWorkGraph, threadWorkKey } from "./sources.ts";
import { observeThreadWork, requestRuns } from "./threadWork.ts";
import { workflowWorkNodes } from "./workflowSource.ts";

type Shell = OrchestrationV2ThreadShell;

export interface WorkThreadView {
  /** Keeps its identity while only streamed text moves. */
  readonly structure: ThreadStructure | null;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly status: EnvironmentThreadStatus;
  readonly failed: boolean;
  readonly sequence: number;
  readonly history: ThreadHistoryMeta;
}

export interface WorkSummaries {
  readonly leadShell: Shell | null;
  readonly descendants: ReadonlyArray<Shell>;
  readonly sequence: number;
  readonly live: boolean;
  /** Keeps its identity while the same threads are hidden. */
  readonly isHidden: (threadId: ThreadId) => boolean;
}

export interface WorkFamily {
  readonly read: "pending" | "failed" | "settled";
  /** The response's own rows, not the overview's copies of them. */
  readonly threads: ReadonlyArray<Shell>;
}

export interface WorkCommandOutput {
  /** The user has this command's output open and it has started to arrive. Work never opens it. */
  readonly following: boolean;
  readonly text: string;
}

/**
 * Everything a session may touch. Each watch starts at most the scoped stream the app already has
 * for that thing and its release ends it, so a session's whole traffic is what it holds here.
 */
export interface WorkSessionPort {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly watchConnection: (onChange: () => void) => () => void;
  readonly isConnected: () => boolean;
  readonly watchVisibility: (onChange: () => void) => () => void;
  readonly isVisible: () => boolean;
  readonly watchThread: (threadId: ThreadId, onChange: () => void) => () => void;
  readonly readThread: (threadId: ThreadId) => WorkThreadView;
  readonly watchSummaries: (onChange: () => void) => () => void;
  readonly readSummaries: () => WorkSummaries;
  /** One authorized read of the lead's thread family, held until released. */
  readonly openFamily: (onChange: () => void) => () => void;
  readonly readFamily: () => WorkFamily;
  readonly watchCommandOutput: (
    threadId: ThreadId,
    itemId: TurnItemId,
    onChange: () => void,
  ) => () => void;
  readonly readCommandOutput: (threadId: ThreadId, itemId: TurnItemId) => WorkCommandOutput;
  readonly hostNowMs: () => number;
  readonly monotonicMs: () => number;
  readonly wait: (ms: number, run: () => void) => () => void;
  /** Speaks notices that just began, once each. */
  readonly announce: (notices: ReadonlyArray<WorkNotice>, shown: WorkSnapshot) => void;
  readonly resolve?: M;
}

export interface WorkSnapshot {
  readonly graph: WorkGraph;
  readonly focusKey: string;
  readonly records: ReadonlyArray<WorkRecord>;
  readonly readings: ReadonlyMap<string, WorkReading>;
  readonly coverage: WorkCoverageSummary;
  readonly notices: ReadonlyArray<WorkNotice>;
  /** Loaded history of each opened thread; an agent not in it has only its summary here. */
  readonly histories: ReadonlyMap<ThreadId, ThreadHistoryMeta>;
  readonly family: WorkFamily["read"];
  /** False while disconnected: everything shown is the last known state. */
  readonly connected: boolean;
  /** The host's time for every age shown; it stands still while disconnected. */
  readonly hostNowMs: number;
  readonly responsiveness: WorkResponsiveness;
  /** The sequence of each stream this snapshot reflects. */
  readonly stamps: ReadonlyMap<string, number>;
}

/** Changes landing together are shown together, well inside the two seconds they have. */
const COALESCE_MS = 100;
const AGE_TICK_MS = 60_000;
/** A timer this late means the machine slept, so what arrived meanwhile is not yet known. */
const SUSPENDED_AFTER_MS = 10_000;
/** Longer than the connection takes to probe a socket that outlived a sleep. */
const RESUME_GRACE_MS = 15_000;
const SUMMARIES = "summaries";

interface ThreadWatch {
  readonly release: () => void;
  structure: ThreadStructure | null;
  live: boolean;
  /** Whether it was ever synchronized here; until then it is still opening, not lost. */
  synced: boolean;
}

interface OutputWatch {
  readonly release: () => void;
  openedAtMs: number | null;
  lastOutputAtMs: number | null;
  text: string;
}

/** Runs from its first subscriber to its last. Between those times it holds nothing and does nothing. */
export function createWorkSession(port: WorkSessionPort) {
  const resolve = port.resolve ?? mSource;
  const leadKey = threadWorkKey(port.threadId);
  const listeners = new Set<() => void>();
  const threads = new Map<ThreadId, ThreadWatch>();
  const outputs = new Map<string, OutputWatch>();
  let releases: Array<() => void> = [];
  let tracker = createWorkResponsiveness();
  let noticeState: WorkNoticeState = NO_WORK_NOTICES;
  let focusKey = leadKey;
  let workflow: ReturnType<typeof workflowWorkNodes> | undefined;
  let descendants: ReadonlyArray<Shell> | null = null;
  let derived: {
    readonly inputs: ReadonlyArray<unknown>;
    readonly graph: WorkGraph;
    readonly records: ReadonlyArray<WorkRecord>;
  } | null = null;
  let snapshot: WorkSnapshot | null = null;
  let cancelUpdate: (() => void) | null = null;
  let cancelDeadline: (() => void) | null = null;
  let uncertainUntilMs = 0;
  /** Stops while disconnected, so nothing on screen keeps aging on a state nobody confirmed. */
  let shownNowMs: number | null = null;

  const scheduleUpdate = () => {
    if (releases.length === 0 || cancelUpdate !== null || !port.isVisible()) return;
    cancelUpdate = port.wait(COALESCE_MS, () => {
      cancelUpdate = null;
      update();
    });
  };

  const threadChanged = (threadId: ThreadId) => {
    const watch = threads.get(threadId);
    if (watch === undefined) return;
    const view = port.readThread(threadId);
    const live = view.status === "live" && !view.failed;
    if (watch.live && live && view.structure !== watch.structure && port.isVisible()) {
      tracker.received(threadId, view.sequence, port.monotonicMs());
    } else if (watch.live && !live) tracker.interrupt(threadId);
    // What a stream holds when it starts or resumes is history, not a live update.
    if (!watch.live) tracker.baseline(threadId, view.sequence);
    watch.structure = view.structure;
    watch.live = live;
    watch.synced ||= live;
    scheduleUpdate();
  };

  const summariesChanged = () => {
    const next = port.readSummaries();
    if (descendants !== null && next.descendants !== descendants && next.live && port.isVisible()) {
      tracker.received(SUMMARIES, next.sequence, port.monotonicMs());
    } else {
      if (!next.live) tracker.interrupt(SUMMARIES);
      tracker.baseline(SUMMARIES, next.sequence);
    }
    descendants = next.live ? next.descendants : null;
    scheduleUpdate();
  };

  /** Rows of the lead's tree, each the newer of the overview's copy and the family read's own. */
  const readShells = (summaries: WorkSummaries, family: WorkFamily) => {
    const read = new Map(family.threads.map((shell) => [shell.id, shell]));
    const newest = (shell: Shell) => {
      const other = read.get(shell.id);
      return other !== undefined &&
        DateTime.toEpochMillis(other.updatedAt) > DateTime.toEpochMillis(shell.updatedAt)
        ? other
        : shell;
    };
    const rows = summaries.descendants.map(newest);
    return [...rows, ...agentForks(port.threadId, rows, family.threads)];
  };

  const deriveGraph = (summaries: WorkSummaries, family: WorkFamily) => {
    const details = [...threads].flatMap(([threadId, { structure }]) =>
      structure === null ? [] : [[threadId, structure] as const],
    );
    const staleDetails = new Set(
      [...threads].flatMap(([threadId, { live }]) => (!live && summaries.live ? [threadId] : [])),
    );
    const inputs = [
      [...staleDetails].join(),
      summaries.leadShell,
      summaries.descendants,
      summaries.isHidden,
      family.threads,
      family.read,
      workflow,
      ...details.flat(),
    ];
    if (
      derived !== null &&
      derived.inputs.length === inputs.length &&
      derived.inputs.every((value, index) => value === inputs[index])
    ) {
      return derived;
    }
    const graph = deriveWorkGraph({
      environmentId: port.environmentId,
      threadId: port.threadId,
      leadShell: summaries.leadShell,
      details: new Map(details),
      staleDetails,
      shells: readShells(summaries, family),
      familyComplete: family.read === "settled",
      isThreadHidden: summaries.isHidden,
      ...(workflow === undefined ? {} : { workflow }),
      resolve,
    });
    const records = [
      ...[...graph.nodes.values()].flatMap((node) => summaryWorkRecords(node, resolve)),
      ...details.flatMap(([threadId, projection]) =>
        threadWorkRecords({
          nodeKey: threadWorkKey(threadId),
          projection,
          runIds: new Set(requestRuns(projection).map((run) => run.id)),
          resolve,
        }),
      ),
    ];
    return (derived = { inputs, graph, records });
  };

  const threadOf = (node: WorkNode | undefined): ThreadId[] =>
    node?.target && node.target.linkedLabel === undefined ? [node.target.threadId] : [];

  /** Only what is open: the lead, the focused agent, and the branch it is shown in. */
  const watchOpened = (graph: WorkGraph) => {
    const path = workPath(graph, focusKey);
    const opened = new Set<ThreadId>([
      port.threadId,
      ...threadOf(path.at(-1)),
      ...threadOf(path.at(-2)),
    ]);
    for (const [threadId, watch] of threads) {
      if (opened.has(threadId)) continue;
      tracker.interrupt(threadId);
      threads.delete(threadId);
      watch.release();
    }
    let added = false;
    for (const threadId of opened) {
      if (threads.has(threadId)) continue;
      added = true;
      const release = port.watchThread(threadId, () => threadChanged(threadId));
      const view = port.readThread(threadId);
      const live = view.status === "live" && !view.failed;
      tracker.baseline(threadId, view.sequence);
      threads.set(threadId, { release, structure: view.structure, live, synced: live });
    }
    return added;
  };

  const coverageOf = (node: WorkNode, family: WorkFamily, connected: boolean): WorkCoverage => {
    const [threadId] = threadOf(node);
    if (threadId === undefined) return { kind: "parent_only" };
    const watch = threads.get(threadId);
    if (watch !== undefined && watch.structure !== null) {
      const view = port.readThread(threadId);
      if (watch.synced || !connected || view.failed) {
        return {
          kind: "watched",
          current: watch.live && connected && port.hostNowMs() >= uncertainUntilMs,
          observation: view.projection === null ? null : observeThreadWork(view.projection),
        };
      }
    }
    // A summary counts only once the family read has settled what the summaries cover.
    return family.read === "settled" && node.changedAtMs !== null
      ? { kind: "snapshot", updatedAtMs: node.changedAtMs }
      : { kind: "unknown" };
  };

  const outputChanged = (key: string, threadId: ThreadId, itemId: TurnItemId) => {
    const watch = outputs.get(key);
    if (watch === undefined) return;
    const { text } = port.readCommandOutput(threadId, itemId);
    // What the stream replays when it opens or reopens is old output.
    if (watch.openedAtMs !== null && text !== watch.text) watch.lastOutputAtMs = port.hostNowMs();
    watch.text = text;
    scheduleUpdate();
  };

  const readNode = (coverage: WorkCoverage, hostNowMs: number, commands: Set<string>) => {
    const state = coverage.kind === "watched" ? coverage.observation?.state : undefined;
    if (state?.kind !== "command") return readWork(coverage, { hostNowMs });
    const { threadId, itemId } = state;
    const key = JSON.stringify([threadId, itemId]);
    commands.add(key);
    let watch = outputs.get(key);
    if (watch === undefined) {
      const release = port.watchCommandOutput(threadId, itemId, () =>
        outputChanged(key, threadId, itemId),
      );
      const { text } = port.readCommandOutput(threadId, itemId);
      watch = { release, openedAtMs: null, lastOutputAtMs: null, text };
      outputs.set(key, watch);
    }
    // Coverage starts when it is first seen open, and starts over after any break.
    const following =
      coverage.kind === "watched" &&
      coverage.current &&
      port.readCommandOutput(threadId, itemId).following;
    if (!following) watch.openedAtMs = watch.lastOutputAtMs = null;
    else watch.openedAtMs ??= hostNowMs;
    const { openedAtMs, lastOutputAtMs } = watch;
    return readWork(coverage, {
      hostNowMs,
      output: openedAtMs === null ? null : { openedAtMs, lastOutputAtMs },
    });
  };

  /** Host time at which the same records would read differently; Infinity when they never will. */
  const changesAtMs = (readings: ReadonlyArray<WorkReading>, hostNowMs: number) =>
    Math.min(
      readings.some((reading) => reading.kind !== "settled") ? hostNowMs + AGE_TICK_MS : Infinity,
      uncertainUntilMs > hostNowMs ? uncertainUntilMs : Infinity,
      ...readings.map((reading) => readingChangesAtMs(reading) ?? Infinity),
    );

  /** The one timer: the next change of a reading, or an update still missing from the screen. */
  const armDeadline = (dueAtMs: number) => {
    cancelDeadline?.();
    cancelDeadline = null;
    const armedAtMs = port.hostNowMs();
    const lateAtMs = tracker.nextDeadlineMs();
    const ms = Math.max(
      1,
      Math.min(
        dueAtMs - armedAtMs,
        lateAtMs === null ? Infinity : lateAtMs - port.monotonicMs() + 1,
      ),
    );
    if (!Number.isFinite(ms)) return;
    cancelDeadline = port.wait(ms, () => {
      const nowMs = port.hostNowMs();
      if (nowMs - (armedAtMs + ms) > SUSPENDED_AFTER_MS) uncertainUntilMs = nowMs + RESUME_GRACE_MS;
      tracker.expire(port.monotonicMs());
      if (nowMs >= dueAtMs || uncertainUntilMs > nowMs || tracker.read().delayed) update();
      else armDeadline(dueAtMs);
    });
  };

  function update() {
    cancelUpdate?.();
    cancelUpdate = null;
    if (releases.length === 0 || !port.isVisible()) return;
    tracker.expire(port.monotonicMs());
    const summaries = port.readSummaries();
    const family = port.readFamily();
    let { graph, records } = deriveGraph(summaries, family);
    if (!graph.nodes.has(focusKey)) focusKey = leadKey;
    // An opened thread the client already holds is shown at once, not one update later.
    if (watchOpened(graph)) ({ graph, records } = deriveGraph(summaries, family));
    const connected = port.isConnected();
    const hostNowMs = port.hostNowMs();
    if (connected || shownNowMs === null) shownNowMs = hostNowMs;
    const commands = new Set<string>();
    const entries: WorkMonitorEntry[] = [];
    for (const node of graph.nodes.values()) {
      if (node.kind !== "agent") continue;
      const coverage = coverageOf(node, family, connected);
      entries.push({
        nodeKey: node.key,
        coverage,
        reading: readNode(coverage, hostNowMs, commands),
      });
    }
    for (const [key, { release }] of outputs) {
      if (commands.has(key)) continue;
      outputs.delete(key);
      release();
    }
    noticeState = nextWorkNotices(noticeState, entries);
    const coverage = summarizeWorkCoverage(entries);
    snapshot = {
      graph,
      focusKey,
      records,
      readings: new Map(entries.map(({ nodeKey, reading }) => [nodeKey, reading])),
      coverage,
      notices: noticeState.notices,
      histories: new Map(
        [...threads.keys()].map((threadId) => [threadId, port.readThread(threadId).history]),
      ),
      family: family.read,
      connected,
      hostNowMs: shownNowMs,
      responsiveness: tracker.read(),
      stamps: new Map([
        [SUMMARIES, summaries.sequence],
        ...[...threads.keys()].map(
          (threadId) => [threadId, port.readThread(threadId).sequence] as const,
        ),
      ]),
    };
    armDeadline(
      changesAtMs(
        entries.map((entry) => entry.reading),
        hostNowMs,
      ),
    );
    if (noticeState.began.length > 0) port.announce(noticeState.began, snapshot);
    for (const listener of listeners) listener();
  }

  const pause = () => {
    cancelUpdate?.();
    cancelDeadline?.();
    cancelUpdate = cancelDeadline = null;
    for (const stream of [SUMMARIES, ...threads.keys()]) tracker.interrupt(stream);
  };

  const start = () => {
    descendants = port.readSummaries().live ? port.readSummaries().descendants : null;
    tracker.baseline(SUMMARIES, port.readSummaries().sequence);
    releases = [
      port.watchConnection(scheduleUpdate),
      port.watchVisibility(() => (port.isVisible() ? update() : pause())),
      port.watchSummaries(summariesChanged),
      port.openFamily(scheduleUpdate),
    ];
    update();
  };

  const stop = () => {
    pause();
    for (const release of releases) release();
    for (const watch of [...threads.values(), ...outputs.values()]) watch.release();
    releases = [];
    threads.clear();
    outputs.clear();
    tracker = createWorkResponsiveness();
    noticeState = NO_WORK_NOTICES;
    workflow = undefined;
    descendants = derived = snapshot = shownNowMs = null;
    uncertainUntilMs = 0;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) stop();
      };
    },
    getSnapshot: () => snapshot,
    /** Opens an agent's branch, which is what makes its own detail watched. */
    focus: (key: string) => {
      if (focusKey === key) return;
      focusKey = key;
      update();
    },
    /** Steps of the workflow run the lead is a step of, read once when the viewer asked. */
    showWorkflow: (detail: WorkflowRunDetail) => {
      workflow = workflowWorkNodes(port.environmentId, detail, resolve);
      update();
    },
    /** The view on screen now reflects `shown`. */
    reflected: (shown: WorkSnapshot) => {
      if (releases.length === 0) return;
      const nowMs = port.monotonicMs();
      for (const [stream, sequence] of shown.stamps) tracker.reflected(stream, sequence, nowMs);
      if (shown.responsiveness.delayed && !tracker.read().delayed) scheduleUpdate();
    },
  };
}

export type WorkSession = ReturnType<typeof createWorkSession>;
