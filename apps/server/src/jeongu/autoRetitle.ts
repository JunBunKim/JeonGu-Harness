import {
  isCompactionCommandMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RunId,
} from "@t3tools/contracts";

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
    input.thread.archivedAt === null &&
    input.thread.deletedAt === null &&
    input.thread.lineage.relationshipToParent === null &&
    input.thread.lineage.sideChat !== true &&
    input.thread.titleRenamed === false &&
    input.thread.titleRegeneration == null &&
    input.ownerLock === null
  );
}

export function isAutoRetitleRunCurrent(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runId: RunId;
  readonly runOrdinal: number;
}): boolean {
  const target = input.runs.find((run) => run.id === input.runId);
  if (
    target === undefined ||
    target.ordinal !== input.runOrdinal ||
    !isEligibleOwnerRun({ run: target, messages: input.messages })
  ) {
    return false;
  }
  return !input.runs.some(
    (run) =>
      run.id !== target.id &&
      run.ordinal > input.runOrdinal &&
      isEligibleOwnerRun({ run, messages: input.messages }),
  );
}

export function filterAutoRetitleContextMessages(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly maxRunOrdinal: number;
}): ReadonlyArray<OrchestrationV2ConversationMessage> {
  const eligibleRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.ordinal <= input.maxRunOrdinal &&
          isEligibleOwnerRun({ run, messages: input.messages }),
      )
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
