import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  deriveBlockedOnThreadWait,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "../state/models.ts";
import { deriveThreadPendingBackgroundTasks } from "../state/threadExecution.ts";
import type { WorkPhase } from "./graph.ts";

export type ThreadRun = OrchestrationV2ThreadProjection["runs"][number];
export type ThreadRunAttempt = OrchestrationV2ThreadProjection["attempts"][number];

/** The recorded reason work is not expected to change, so its silence means nothing. */
export type WorkWaitReason =
  | "queue"
  | "held"
  | "starting"
  | "approval"
  | "answer"
  | "agents"
  | "background"
  | "retry"
  | "usage_limit"
  | "parked"
  | "checkpoint";

export interface WorkWait {
  readonly reason: WorkWaitReason;
  /** The recorded deadline, when there is one. */
  readonly untilMs: number | null;
}

export interface ThreadWork {
  readonly run: ThreadRun | null;
  readonly attempt: ThreadRunAttempt | null;
  readonly phase: WorkPhase;
  readonly wait: WorkWait | null;
}

export const epochMs = (value: DateTime.Utc | null | undefined): number | null =>
  value ? DateTime.toEpochMillis(value) : null;

export function isoMs(value: string | null | undefined): number | null {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

const STARTED_STATUSES: ReadonlySet<ThreadRun["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** The run the thread is on: the live one, else the next queued one, else the last one. */
function currentThreadRun(runs: ReadonlyArray<ThreadRun>): ThreadRun | null {
  let live: ThreadRun | null = null;
  let next: ThreadRun | null = null;
  let last: ThreadRun | null = null;
  for (const run of runs) {
    if (last === null || run.ordinal > last.ordinal) last = run;
    if (STARTED_STATUSES.has(run.status) && (live === null || run.ordinal > live.ordinal)) {
      live = run;
    }
    if (run.status !== "queued") continue;
    if (next === null || (run.queuePosition ?? Infinity) < (next.queuePosition ?? Infinity)) {
      next = run;
    }
  }
  return live ?? next ?? last;
}

function currentRunAttempt(
  attempts: ReadonlyArray<ThreadRunAttempt>,
  run: ThreadRun | null,
): ThreadRunAttempt | null {
  if (run === null) return null;
  let latest: ThreadRunAttempt | null = null;
  for (const attempt of attempts) {
    if (attempt.runId !== run.id) continue;
    if (attempt.id === run.activeAttemptId) return attempt;
    if (latest === null || attempt.attemptOrdinal > latest.attemptOrdinal) latest = attempt;
  }
  return latest;
}

/**
 * The runs of the request the thread's current run belongs to: from the message a person sent,
 * through the wakes, continuations and restarts that followed it. Any other message still waiting
 * in the queue is another request.
 */
export function requestRuns(
  projection: Pick<ThreadStructure, "runs" | "messages">,
): ReadonlyArray<ThreadRun> {
  const current = currentThreadRun(projection.runs);
  if (current === null) return [];
  const authors = new Map(
    projection.messages.map((message) => [
      message.id,
      message.notification === undefined && message.delegatedCompletion === undefined
        ? message.createdBy
        : "system",
    ]),
  );
  const startsRequest = (run: ThreadRun) =>
    run.restartContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    (authors.get(run.userMessageId) ?? "user") === "user";
  const runs = projection.runs
    .filter((run) => run === current || run.status !== "queued" || !startsRequest(run))
    .sort((left, right) => left.ordinal - right.ordinal);
  let first = runs.indexOf(current);
  let end = first + 1;
  while (first > 0 && !startsRequest(runs[first]!)) first -= 1;
  while (end < runs.length && !startsRequest(runs[end]!)) end += 1;
  return runs.slice(first, end);
}

type RequestSource = Pick<ThreadStructure, "nodes" | "runtimeRequests">;

/** Requests of `run` still waiting for a person. One the run works past does not hold it. */
export function pendingRunRequests(projection: RequestSource, run: ThreadRun | null) {
  if (run === null) return [];
  const pending = projection.runtimeRequests.filter((request) => request.status === "pending");
  if (pending.length === 0) return [];
  const runNodes = new Set(
    projection.nodes.filter((node) => node.runId === run.id).map((node) => node.id),
  );
  return pending.filter((request) => runNodes.has(request.nodeId));
}

/** The latest row, when it is a provider failure the provider said it would retry. */
function announcedRetry(projection: Pick<ThreadStructure, "turnItems">, run: ThreadRun) {
  const last = projection.turnItems.findLast((item) => item.runId === run.id);
  if (last?.type !== "error" || last.retry === undefined) return null;
  const delay = last.retry.retryDelayMs;
  return { untilMs: delay === null ? null : DateTime.toEpochMillis(last.updatedAt) + delay };
}

const isLiveItem = (item: { readonly status: OrchestrationV2TurnItem["status"] }) =>
  item.status === "running" || item.status === "waiting" || item.status === "pending";

type StructureItem = ThreadStructure["turnItems"][number];
type ToolItem = Exclude<StructureItem, { readonly type: "assistant_message" | "reasoning" }>;
const isToolItem = (item: StructureItem): item is ToolItem =>
  item.type !== "assistant_message" && item.type !== "reasoning";

/** Whether everything the run is executing is a wait for other agents. */
function waitsOnlyOnAgents(projection: ThreadStructure, run: ThreadRun): boolean {
  if (
    deriveBlockedOnThreadWait({
      activeRun: run,
      turnItems: projection.turnItems.filter(isToolItem),
    })
  ) {
    return true;
  }
  let waiting = false;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id || !isLiveItem(item)) continue;
    // A streaming message or plan is not execution; any other tool is work of its own.
    if (item.type === "subagent" && item.origin === "provider_native") waiting = true;
    else if (
      item.type === "command_execution" ||
      item.type === "dynamic_tool" ||
      item.type === "file_change" ||
      item.type === "file_search" ||
      item.type === "web_search" ||
      item.type === "assistant_message" ||
      item.type === "reasoning"
    ) {
      return false;
    }
  }
  return waiting;
}

const at = (phase: WorkPhase, reason: WorkWaitReason, untilMs: number | null = null) => ({
  phase,
  wait: { reason, untilMs },
});

function phaseOf(
  projection: ThreadStructure,
  run: ThreadRun | null,
): Pick<ThreadWork, "phase" | "wait"> {
  if (run === null) return { phase: "unknown", wait: null };
  const recovery = projection.thread.limitRecovery;
  if (recovery && recovery.runId === run.id) {
    return at("paused", "usage_limit", isoMs(recovery.resetAt));
  }
  switch (run.status) {
    case "queued":
      return run.queueHeld === true ? at("held", "held") : at("queued", "queue");
    case "preparing":
    case "starting":
      return at("starting", "starting");
    case "waiting":
      return at("waiting", "checkpoint");
    case "running": {
      const blocking = pendingRunRequests(projection, run).find(
        (request) => request.responseCapability.type === "live",
      );
      if (blocking !== undefined) {
        return at("waiting", blocking.kind === "user_input" ? "answer" : "approval");
      }
      const retry = announcedRetry(projection, run);
      if (retry !== null) return at("retrying", "retry", retry.untilMs);
      if (waitsOnlyOnAgents(projection, run)) return at("waiting", "agents");
      return { phase: "running", wait: null };
    }
    case "completed": {
      // Its turn ended, but it declared it resumes when this work does.
      const background = deriveThreadPendingBackgroundTasks(projection);
      if (!backgroundWorkHoldsCompletion(background)) return { phase: "completed", wait: null };
      if (backgroundWorkNeedsUserAction(background)) return at("waiting", "answer");
      return at(
        "waiting",
        background.some((task) => task.kind === "subagent") ? "agents" : "background",
      );
    }
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { phase: run.status, wait: null };
  }
}

export function deriveThreadWork(projection: ThreadStructure): ThreadWork {
  const run = currentThreadRun(projection.runs);
  return {
    run,
    attempt: currentRunAttempt(projection.attempts, run),
    ...phaseOf(projection, run),
  };
}

/** What a synchronized thread shows about its agent right now. */
export interface WorkObservation {
  /** The run and attempt; a notice belongs to one attempt. */
  readonly identity: string;
  readonly state:
    | { readonly kind: "settled" }
    | { readonly kind: "waiting"; readonly wait: WorkWait }
    | {
        readonly kind: "command";
        readonly threadId: ThreadId;
        readonly itemId: TurnItemId;
        readonly startedAtMs: number | null;
      }
    | { readonly kind: "active" }
    | { readonly kind: "unknown" };
  /** Host time of the newest relevant record, never of a heartbeat or a replay. */
  readonly lastChangeMs: number | null;
}

/**
 * The running command the agent is blocked on. One it left running in the background says nothing
 * about the rest of its work, so it is skipped once the agent has moved past it.
 */
function blockingCommand(projection: OrchestrationV2ThreadProjection, run: ThreadRun) {
  const listed = new Set(
    projection.providerThreads.flatMap((thread) =>
      (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
        task.nativeItemId === undefined ? [task.taskId] : [task.taskId, task.nativeItemId],
      ),
    ),
  );
  const items = projection.turnItems.filter((item) => item.runId === run.id);
  return items.find((item) => {
    if (item.type !== "command_execution" || item.status !== "running" || item.monitor === true) {
      return false;
    }
    const nativeId = item.nativeItemRef?.nativeId;
    const inBackground = nativeId != null && listed.has(nativeId);
    return !items.some(
      (later) =>
        later.ordinal > item.ordinal &&
        (inBackground || later.type === "assistant_message" || later.type === "reasoning"),
    );
  });
}

export function observeThreadWork(projection: OrchestrationV2ThreadProjection): WorkObservation {
  const work = deriveThreadWork(projection);
  const { run, attempt } = work;
  if (run === null) return { identity: "", state: { kind: "unknown" }, lastChangeMs: null };
  let lastChangeMs = -Infinity;
  const changed = (value: DateTime.Utc | null | undefined) => {
    if (value) lastChangeMs = Math.max(lastChangeMs, DateTime.toEpochMillis(value));
  };
  // A native child's rows share the run; its progress is not this agent's.
  const isOwn = (providerThreadId: string | null | undefined) =>
    providerThreadId == null || attempt === null || providerThreadId === attempt.providerThreadId;
  changed(run.requestedAt);
  changed(run.startedAt);
  changed(run.completedAt);
  changed(attempt?.startedAt);
  changed(attempt?.completedAt);
  for (const item of projection.turnItems) {
    if (item.runId === run.id && isOwn(item.providerThreadId)) changed(item.updatedAt);
  }
  const runNodes = new Set<string>();
  for (const node of projection.nodes) {
    if (node.runId !== run.id) continue;
    runNodes.add(node.id);
    if (!isOwn(node.providerThreadId)) continue;
    changed(node.startedAt);
    changed(node.completedAt);
  }
  for (const request of projection.runtimeRequests) {
    if (!runNodes.has(request.nodeId)) continue;
    changed(request.createdAt);
    changed(request.resolvedAt);
  }
  const identity = `${run.id}:${attempt?.id ?? ""}`;
  const last = Number.isFinite(lastChangeMs) ? lastChangeMs : null;
  if (work.wait !== null) {
    return { identity, state: { kind: "waiting", wait: work.wait }, lastChangeMs: last };
  }
  if (work.phase !== "running") return { identity, state: { kind: "settled" }, lastChangeMs: last };
  const command = blockingCommand(projection, run);
  return {
    identity,
    state:
      command === undefined
        ? { kind: "active" }
        : {
            kind: "command",
            threadId: projection.thread.id,
            itemId: command.id,
            startedAtMs: epochMs(command.startedAt),
          },
    lastChangeMs: last,
  };
}
