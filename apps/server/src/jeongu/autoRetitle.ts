import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";

import { isWorkflowAgentThread } from "../orchestration-v2/DispatchPolicy.ts";
import type { OwnerTitleLock } from "./ownerTitleLock.ts";

export function isEligibleOwnerTurnMessage(
  message: OrchestrationV2ConversationMessage | undefined,
): boolean {
  return (
    message !== undefined &&
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.idleCompaction === undefined &&
    !isCompactionCommandMessage(message)
  );
}

export function isEligibleOwnerRun(input: {
  readonly run: OrchestrationV2Run;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): boolean {
  if (input.run.status !== "completed") return false;
  const initiating = input.messages.find((message) => message.id === input.run.userMessageId);
  if (!isEligibleOwnerTurnMessage(initiating)) return false;
  return input.messages.every(
    (message) =>
      message.runId !== input.run.id ||
      message.role !== "user" ||
      isEligibleOwnerTurnMessage(message),
  );
}

/** A workflow step or a scheduled task's own thread, whose title names that work. */
export function isAutomationThread(thread: OrchestrationV2AppThread): boolean {
  return isWorkflowAgentThread(thread) || thread.lineage.scheduledTask === true;
}

export function isAutoRetitleThreadEligible(thread: OrchestrationV2AppThread): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.lineage.relationshipToParent === null &&
    thread.lineage.sideChat !== true &&
    thread.titleRegeneration == null &&
    // A moved or imported title arrives without its owner's lock, so only a generated one may change.
    (thread.historyOrigin !== "v1_import" || thread.titleRenamed === false) &&
    !isAutomationThread(thread)
  );
}

export function shouldScheduleAutoRetitle(input: {
  readonly autoRetitleThreads: boolean;
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly ownerLock: OwnerTitleLock | null;
}): boolean {
  return (
    input.autoRetitleThreads === true &&
    input.run.ordinal >= 2 &&
    isEligibleOwnerRun({ run: input.run, messages: input.messages }) &&
    isAutoRetitleThreadEligible(input.thread) &&
    input.ownerLock === null
  );
}

function indexOwnerEligibility(messages: ReadonlyArray<OrchestrationV2ConversationMessage>) {
  const byId = new Map<string, OrchestrationV2ConversationMessage>();
  const ineligibleRuns = new Set<RunId>();
  for (const message of messages) {
    byId.set(message.id, message);
    if (message.runId !== null && message.role === "user" && !isEligibleOwnerTurnMessage(message)) {
      ineligibleRuns.add(message.runId);
    }
  }
  return { byId, ineligibleRuns };
}

function isEligibleOwnerRunIndexed(
  run: OrchestrationV2Run,
  index: ReturnType<typeof indexOwnerEligibility>,
): boolean {
  return (
    run.status === "completed" &&
    !index.ineligibleRuns.has(run.id) &&
    isEligibleOwnerTurnMessage(index.byId.get(run.userMessageId))
  );
}

export function isAutoRetitleRunCurrent(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runId: RunId;
  readonly runOrdinal: number;
}): boolean {
  const index = indexOwnerEligibility(input.messages);
  const target = input.runs.find((run) => run.id === input.runId);
  if (
    target === undefined ||
    target.ordinal !== input.runOrdinal ||
    !isEligibleOwnerRunIndexed(target, index)
  ) {
    return false;
  }
  return !input.runs.some(
    (run) =>
      run.id !== target.id &&
      run.ordinal > input.runOrdinal &&
      isEligibleOwnerRunIndexed(run, index),
  );
}

export function filterAutoRetitleContextMessages(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly maxRunOrdinal: number;
}): ReadonlyArray<OrchestrationV2ConversationMessage> {
  const index = indexOwnerEligibility(input.messages);
  const eligibleRunIds = new Set(
    input.runs
      .filter((run) => run.ordinal <= input.maxRunOrdinal && isEligibleOwnerRunIndexed(run, index))
      .map((run) => run.id),
  );
  return input.messages.filter(
    (message) =>
      !message.streaming &&
      (message.role === "user" || message.role === "assistant") &&
      message.runId !== null &&
      eligibleRunIds.has(message.runId),
  );
}
