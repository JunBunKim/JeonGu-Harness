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

const REVIEW_PROMPT_START = taskPrompt({ role: "review", task: "" });

export interface ReviewRecords {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  /** The user messages of the thread that asked for the reviews. */
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}

export const remoteChildKey = (child: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) => `${child.environmentId}:${child.threadId}`;

const isActive = (task: OrchestrationV2Subagent) => isOrchestrationV2WorkActive(task.status);
const startOf = ({ startedAt }: OrchestrationV2Subagent) =>
  startedAt === null ? Infinity : DateTime.toEpochMillis(startedAt);

/** The thread's own tasks by the child that ran them, oldest first with queued ones last. */
export const tasksByChild = (threadId: ThreadId, subagents: ReviewRecords["subagents"]) =>
  Map.groupBy(
    subagents
      .filter((task) => task.threadId === threadId && task.origin === "app_owned")
      .toSorted((left, right) => startOf(left) - startOf(right)),
    (task): string =>
      task.childThreadId ??
      (task.remoteChild === undefined ? task.id : remoteChildKey(task.remoteChild)),
  );

/** The task that speaks for a reviewer: one still running, else its last verdict or answer. */
export const standingTask = (tasks: ReadonlyArray<OrchestrationV2Subagent>) =>
  tasks.find(isActive) ??
  tasks.findLast(({ result }) => parseVerdict(result) !== null) ??
  tasks.findLast(({ status }) => status === "completed");

/** Whether a task ended without an acceptance and the user has not written in the thread since. */
const awaitsUser = (threadId: ThreadId, messages: ReviewRecords["messages"]) => {
  const userWroteAt = messages.reduce(
    (latest, message) =>
      message.threadId === threadId &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined
        ? Math.max(latest, DateTime.toEpochMillis(message.createdAt))
        : latest,
    0,
  );
  return (task: OrchestrationV2Subagent) => {
    const verdict = parseVerdict(task.result);
    return (
      verdict !== "ACCEPT" &&
      (verdict !== null || task.status === "completed") &&
      DateTime.toEpochMillis(task.completedAt ?? task.updatedAt) >= userWroteAt
    );
  };
};

/** Why another plain review may not start. No slice names one, so the user's word resets them. */
export function plainReviewRefusal(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  except: ThreadId | undefined,
): string | undefined {
  const isOpen = awaitsUser(threadId, messages);
  const spent = [...tasksByChild(threadId, subagents)].filter(([child, tasks]) => {
    const standing = standingTask(tasks);
    return (
      child !== except &&
      standing !== undefined &&
      tasks.some(({ prompt }) => prompt.endsWith(PLAIN_REVIEW_FORMAT)) &&
      (isActive(standing) || isOpen(standing))
    );
  });
  return spent.length < MAX_REVIEW_ROUNDS
    ? undefined
    : "Two reviews since the user last wrote in this thread were not accepted or are still running, which is the limit whatever their role. Take the open findings to the user. The next review can start once they reply here.";
}

/** Why an agent's message may not go to this child, or undefined when it is no such reviewer. */
export function followUpRefusal(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  child: string,
  startsTurn: boolean,
): string | undefined {
  const tasks = tasksByChild(threadId, subagents).get(child) ?? [];
  if (!tasks.some(({ prompt }) => prompt.startsWith(REVIEW_PROMPT_START))) return undefined;
  const open = tasks.filter(awaitsUser(threadId, messages));
  if (open.length >= MAX_REVIEW_ROUNDS || open.some(({ result }) => parseVerdict(result) !== null))
    return "This review ended without an acceptance, so a message cannot start it again. Ask for a new review if a round is left, or take the open findings to the user. Once they reply in the thread that asked for it, this reviewer can go on.";
  return startsTurn && tasks.some(isActive)
    ? 'This reviewer is still working. Wait for its verdict, or add to its round with `mode: "auto"`.'
    : undefined;
}
