import type { NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";

export interface HumanWaitInterval {
  readonly startMs: number;
  readonly endMs: number | null;
}

export const OPEN_WAIT_RECHECK_MS = 15_000;

const isHumanRuntimeRequest = (kind: OrchestrationV2RuntimeRequest["kind"]): boolean => {
  switch (kind) {
    case "command":
    case "file-read":
    case "file-change":
    case "mcp-elicitation":
    case "permission":
    case "user_input":
    case "auth_refresh":
      return true;
    case "dynamic_tool_call":
      return false;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
};

export const canEndHumanWait = (event: OrchestrationV2DomainEvent): boolean => {
  switch (event.type) {
    case "runtime-request.updated":
      return isHumanRuntimeRequest(event.payload.kind) && event.payload.status !== "pending";
    case "turn-item.updated": {
      const item = event.payload;
      return (
        (item.type === "secret_request" && item.secretStatus !== "pending") ||
        (item.type === "system_notice" &&
          item.proposalCard !== undefined &&
          item.proposalCard.decision !== "pending")
      );
    }
    case "run.updated":
      return isTerminalRunStatus(event.payload.status);
    case "thread.deleted":
      return true;
    default:
      return false;
  }
};

export const extractHumanWaitIntervals = (
  records: {
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
    readonly nodes: ReadonlyArray<{ readonly id: NodeId; readonly runId: RunId | null }>;
    readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  startedAtMs: number,
): ReadonlyArray<HumanWaitInterval> => {
  const activeRuns = new Set(
    records.runs
      .filter((r) => !isTerminalRunStatus(r.status) && r.status !== "queued")
      .map((r) => r.id),
  );
  const activeNodes = new Set(
    records.nodes.filter((n) => n.runId !== null && activeRuns.has(n.runId)).map((n) => n.id),
  );
  const nodeRunById = new Map(records.nodes.map((n) => [n.id, n.runId]));
  const rolledBackRuns = new Set(
    records.runs.filter((r) => r.status === "rolled_back").map((r) => r.id),
  );
  const proposals: Array<{
    readonly startMs: number;
    readonly decidedAtMs: number | null;
    readonly runId: RunId | null;
  }> = [];
  const out: Array<HumanWaitInterval> = [];
  for (const req of records.runtimeRequests) {
    if (!isHumanRuntimeRequest(req.kind)) continue;
    const startMs = DateTime.toEpochMillis(req.createdAt);
    if (req.status === "pending") {
      if (activeNodes.has(req.nodeId)) out.push({ startMs, endMs: null });
    } else if (req.resolvedAt !== null) {
      out.push({ startMs, endMs: DateTime.toEpochMillis(req.resolvedAt) });
    }
  }
  for (const item of records.turnItems) {
    if (item.startedAt === null) continue;
    const startMs = DateTime.toEpochMillis(item.startedAt);
    if (item.type === "secret_request") {
      if (item.secretStatus !== "pending" && item.completedAt !== null) {
        out.push({ startMs, endMs: DateTime.toEpochMillis(item.completedAt) });
      } else if (
        item.runId !== null
          ? activeRuns.has(item.runId)
          : item.nodeId !== null && activeNodes.has(item.nodeId)
      ) {
        out.push({ startMs, endMs: null });
      }
    } else if (item.type === "system_notice" && item.proposalCard && startMs >= startedAtMs) {
      const runId =
        item.runId ?? (item.nodeId !== null ? (nodeRunById.get(item.nodeId) ?? null) : null);
      if (runId !== null && rolledBackRuns.has(runId)) continue;
      const { decision, decidedAt } = item.proposalCard;
      const decidedAtMs =
        decision === "pending" || decidedAt === undefined ? null : Date.parse(decidedAt);
      proposals.push({ startMs, decidedAtMs, runId });
    }
  }
  for (const { startMs, decidedAtMs, runId } of proposals) {
    // A card stops pausing the step once a later turn shows a newer one, even if it is answered after that.
    let endMs = decidedAtMs;
    for (const other of proposals) {
      if (runId === null || other.runId === null || other.runId === runId) continue;
      if (other.startMs > startMs && (endMs === null || other.startMs < endMs)) {
        endMs = other.startMs;
      }
    }
    if (endMs === null || Number.isFinite(endMs)) out.push({ startMs, endMs });
  }
  return out;
};

export const computePauseAwareDeadline = (input: {
  readonly startedAtMs: number;
  readonly timeoutMs: number;
  readonly maxPauseMs: number;
  readonly nowMs: number;
  readonly intervals: ReadonlyArray<HumanWaitInterval>;
}) => {
  const maxPauseMs = Math.max(0, input.maxPauseMs);
  const clipped: Array<readonly [number, number]> = [];
  let openWaitPresent = false;
  for (const { startMs, endMs } of input.intervals) {
    if (endMs === null && startMs <= input.nowMs) openWaitPresent = true;
    const start = Math.max(input.startedAtMs, startMs);
    const end = Math.min(input.nowMs, endMs ?? input.nowMs);
    if (end > start) clipped.push([start, end]);
  }
  clipped.sort((a, b) => a[0] - b[0]);
  let rawPausedMs = 0;
  for (let i = 0; i < clipped.length;) {
    const start = clipped[i]![0];
    let end = clipped[i]![1];
    while (++i < clipped.length && clipped[i]![0] <= end) end = Math.max(end, clipped[i]![1]);
    rawPausedMs += end - start;
  }
  const pausedMs = Math.min(maxPauseMs, rawPausedMs);
  const remainingPauseCapMs = Math.max(0, maxPauseMs - pausedMs);
  const hasOpenWait = openWaitPresent && remainingPauseCapMs > 0;
  const activeElapsedMs = Math.max(0, Math.max(0, input.nowMs - input.startedAtMs) - pausedMs);
  const remainingActiveMs = Math.max(0, Math.max(0, input.timeoutMs) - activeElapsedMs);
  const expired = remainingActiveMs === 0 && !hasOpenWait;
  const nextWakeMs = hasOpenWait
    ? Math.max(1, Math.min(remainingPauseCapMs, OPEN_WAIT_RECHECK_MS))
    : remainingActiveMs;
  return { pausedMs, activeElapsedMs, remainingActiveMs, hasOpenWait, expired, nextWakeMs };
};
