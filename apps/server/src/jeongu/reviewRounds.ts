// What a thread's delegated reviews add up to. A reviewer is one child thread, here or on a linked
// machine. A message that starts it again belongs to the same review, so no send buys a round.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { PLAIN_REVIEW_FORMAT, taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { parseVerdict } from "../orchestration-v2/ProposalGate.ts";
import { MAX_REVIEW_ROUNDS } from "./reviewTransfer.ts";

type Tasks = ReadonlyArray<OrchestrationV2Subagent>;
type Messages = ReadonlyArray<OrchestrationV2ConversationMessage>;

const REVIEW_PROMPT_START = taskPrompt({ role: "review", task: "" });

const isPlainReview = ({ prompt }: OrchestrationV2Subagent) => prompt.endsWith(PLAIN_REVIEW_FORMAT);

/** A review by its brief, for a child on a linked machine whose role is not recorded here. */
export const isReviewTask = (task: OrchestrationV2Subagent) =>
  task.prompt.startsWith(REVIEW_PROMPT_START) || isPlainReview(task);

export const remoteChildKey = (child: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) => `${child.environmentId}:${child.threadId}`;

const isActive = (task: OrchestrationV2Subagent) => isOrchestrationV2WorkActive(task.status);
const startOf = ({ startedAt }: OrchestrationV2Subagent) =>
  startedAt === null ? Infinity : DateTime.toEpochMillis(startedAt);

/** The thread's own tasks by the child that ran them, oldest first with queued ones last. */
export const tasksByChild = (threadId: ThreadId, subagents: Tasks) =>
  Map.groupBy(
    subagents
      .filter((task) => task.threadId === threadId && task.origin === "app_owned")
      .toSorted((left, right) => startOf(left) - startOf(right)),
    (task): string =>
      task.childThreadId ??
      (task.remoteChild === undefined ? task.id : remoteChildKey(task.remoteChild)),
  );

/** The task that speaks for a reviewer: one still running, else its last verdict or answer. */
export const standingTask = (tasks: Tasks) =>
  tasks.find(isActive) ??
  tasks.findLast(({ result }) => parseVerdict(result) !== null) ??
  tasks.findLast(({ status }) => status === "completed");

/** The tasks that still run or ended after the user last wrote in the thread. */
function sinceUserWrote(threadId: ThreadId, messages: Messages, tasks: Tasks) {
  const userWroteAt = messages.reduce(
    (latest, message) =>
      message.threadId === threadId &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined
        ? Math.max(latest, DateTime.toEpochMillis(message.createdAt))
        : latest,
    0,
  );
  return tasks.filter(
    (task) =>
      isActive(task) || DateTime.toEpochMillis(task.completedAt ?? task.updatedAt) >= userWroteAt,
  );
}

/** It answered without accepting. An interrupted task without a verdict spends no round. */
const isUnaccepted = (task: OrchestrationV2Subagent) => {
  const verdict = parseVerdict(task.result);
  return verdict === null ? task.status === "completed" : verdict !== "ACCEPT";
};

/** Why another plain review may not start. No slice names one, so the user's word resets them. */
export function plainReviewRefusal(
  threadId: ThreadId,
  messages: Messages,
  subagents: Tasks,
  except: ThreadId | undefined,
): string | undefined {
  const spent = [...tasksByChild(threadId, subagents)].filter(([child, tasks]) => {
    if (child === except || !tasks.some(isPlainReview)) return false;
    const latest = sinceUserWrote(threadId, messages, tasks).findLast(
      (task) => isActive(task) || isUnaccepted(task) || parseVerdict(task.result) !== null,
    );
    return latest !== undefined && (isActive(latest) || isUnaccepted(latest));
  });
  return spent.length < MAX_REVIEW_ROUNDS
    ? undefined
    : "Two reviews since the user last wrote in this thread were not accepted or are still running, which is the limit whatever their role. Take the open findings to the user. The next review can start once they reply here.";
}

/** Why an agent's message may not start this reviewer again, or undefined when it may. */
export function followUpRefusal(
  threadId: ThreadId,
  messages: Messages,
  tasks: Tasks,
): string | undefined {
  const recent = sinceUserWrote(threadId, messages, tasks);
  if (recent.some((task) => isActive(task) && task.result === null))
    return "This reviewer is still working, so a message cannot start it again. Wait for its verdict.";
  const unaccepted = recent.filter(isUnaccepted);
  return unaccepted.length >= MAX_REVIEW_ROUNDS ||
    unaccepted.some(({ result }) => parseVerdict(result) !== null)
    ? "This review ended without an acceptance, so a message cannot start it again. Ask for a new review if a round is left, or take the open findings to the user. Once they reply in the thread that asked for it, this reviewer can go on."
    : undefined;
}
