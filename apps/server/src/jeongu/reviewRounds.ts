// What a thread's delegated reviews on this machine add up to. A reviewer is one child thread. A
// message that starts it again belongs to the same review, so no send buys a round.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { PLAIN_REVIEW_FORMAT, taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { readServerReviewBrief, type ResolvedGitReview } from "../mcp/gitReviewBrief.ts";
import {
  extractSection,
  parseVerdict,
  SERVER_BRIEF_HEADER_RE,
  validatePremiseCheckBody,
} from "../orchestration-v2/ProposalGate.ts";
import { normalizeWorkspacePath } from "./handoffIntegrity.ts";
import { MAX_REVIEW_ROUNDS, type ReviewTarget } from "./reviewTransfer.ts";

const MAX_UNACCEPTED_REVIEWS = 6;

const rethinkFirst = (where: string) =>
  `Two reviews in a row were not accepted. Before you edit anything else, stop and rethink the whole task, with the engineering-principles skill if you have it. Name what both attempts assumed, find an observation that would prove it wrong, and make it. Then change course, shrink the job, or stay if the evidence supports that, and go on without asking. The next review says so under \`## Premise check\`, with \`Assumed:\`, \`Alternative:\` and \`Why stay/pivot:\`, ${where}. Go to the user only if no tested idea is left, a reason you already found comes back, or the new course leaves what they approved.`;
const TAKE_TO_USER =
  "Six reviews in a row were not accepted. Stop here and take the open findings to the user, with what you assumed and tested. The next review can start once they reply in this thread.";

type Tasks = ReadonlyArray<OrchestrationV2Subagent>;
type Prompted = Pick<OrchestrationV2Subagent, "prompt">;

/** What the thread that asked for the reviews holds: its tasks, and its user messages. */
interface ReviewRecords {
  readonly subagents: Tasks;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}

const IMPLEMENTATION_START = taskPrompt({ role: "implementation", task: "" });

export const isPlainReview = ({ prompt }: Prompted) =>
  prompt.endsWith(PLAIN_REVIEW_FORMAT) && !prompt.startsWith(IMPLEMENTATION_START);

const isProposalReview = ({ prompt }: Prompted) =>
  /^PROPOSAL_SHA256: /mu.test(SERVER_BRIEF_HEADER_RE.exec(prompt)?.[1] ?? "");

const isActive = (task: OrchestrationV2Subagent) => isOrchestrationV2WorkActive(task.status);
const startOf = ({ startedAt }: OrchestrationV2Subagent) =>
  startedAt === null ? Infinity : DateTime.toEpochMillis(startedAt);

const endOf = ({ completedAt, updatedAt }: OrchestrationV2Subagent) =>
  DateTime.toEpochMillis(completedAt ?? updatedAt);

/** The thread's own tasks by the child that ran them, oldest first with queued ones last. */
export const tasksByChild = (threadId: ThreadId, subagents: Tasks) =>
  Map.groupBy(
    subagents
      .filter((task) => task.threadId === threadId && task.origin === "app_owned")
      .toSorted((left, right) => startOf(left) - startOf(right)),
    (task) => task.childThreadId,
  );

/** The task that speaks for a reviewer: one still running, else its last verdict or answer. */
export const standingTask = (tasks: Tasks) =>
  tasks.find(isActive) ??
  tasks.findLast(({ result }) => parseVerdict(result) !== null) ??
  tasks.findLast(({ status }) => status === "completed");

/** The tasks that still run or ended after the user last wrote in the thread. */
function sinceUserWrote(threadId: ThreadId, messages: ReviewRecords["messages"], tasks: Tasks) {
  const userWroteAt = messages.reduce(
    (latest, message) =>
      message.threadId === threadId &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined
        ? Math.max(latest, DateTime.toEpochMillis(message.createdAt))
        : latest,
    0,
  );
  return tasks.filter((task) => isActive(task) || endOf(task) >= userWroteAt);
}

/**
 * It ended without an acceptance that counts, which one does not when work it left open then failed.
 * An interrupted task without a verdict spends no round.
 */
const isUnaccepted = (task: OrchestrationV2Subagent) => {
  const verdict = parseVerdict(task.result);
  const work = task.outstandingWork?.state;
  return verdict === null
    ? task.status === "completed"
    : verdict !== "ACCEPT" || work === "failed" || work === "cancelled";
};

type Commits = Pick<ReviewTarget, "checkout" | "baseSha">;
const loopOfCommits = ({ checkout, baseSha }: Commits) =>
  `${normalizeWorkspacePath(checkout) ?? checkout}|${baseSha}`;

const PLAIN = "plain";
/** What a review goes round about: the same commits, or for plain reviews the whole thread. */
function loopOf(task: Prompted): string | undefined {
  const brief = readServerReviewBrief(task.prompt);
  return brief !== undefined ? loopOfCommits(brief) : isPlainReview(task) ? PLAIN : undefined;
}

/** What names the rethink a review states. Reviews that repeat it still belong to that one rethink. */
function rethinkOf({ prompt }: Prompted): string | undefined {
  const brief = readServerReviewBrief(prompt);
  if (brief !== undefined) return brief.statesRethink ? brief.anchorPath : undefined;
  if (!validatePremiseCheckBody(prompt).ok) return undefined;
  return extractSection(prompt, "Premise check")
    ?.match(/(?:Assumed|Alternative|Why stay\/pivot):.*/giu)
    ?.join("\n");
}

/** The reviews of one loop since the user last wrote or one was accepted, as their answers came. */
function unacceptedReviews(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  loop: string,
  except?: ThreadId,
) {
  const latest = [...tasksByChild(threadId, subagents)].flatMap(([child, tasks]) => {
    const review = tasks.find((task) => loopOf(task) === loop);
    if (child === null || child === except || review === undefined) return [];
    const task = sinceUserWrote(threadId, messages, tasks).findLast(
      (candidate) =>
        isActive(candidate) ||
        parseVerdict(candidate.result) !== null ||
        (loop === PLAIN && isUnaccepted(candidate)),
    );
    return task === undefined ? [] : [{ task, rethink: rethinkOf(review) }];
  });
  const ended = latest
    .filter(({ task }) => !isActive(task))
    .toSorted((left, right) => endOf(left.task) - endOf(right.task));
  let [inARow, sinceRethink] = [0, 0];
  let lastRethink: string | undefined;
  for (const { task, rethink } of ended) {
    if (!isUnaccepted(task)) {
      [inARow, sinceRethink] = [0, 0];
      continue;
    }
    const isNew = rethink !== undefined && rethink !== lastRethink;
    [inARow, sinceRethink] = [inARow + 1, isNew ? 1 : sinceRethink + 1];
    lastRethink = rethink ?? lastRethink;
  }
  return { inARow, sinceRethink, lastRethink, running: latest.length - ended.length };
}

/** Why another review of this loop may not start, or undefined when it may. */
function loopRefusal(
  { inARow, sinceRethink, lastRethink, running }: ReturnType<typeof unacceptedReviews>,
  rethink: string | undefined,
  where: string,
): string | undefined {
  if (inARow >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
  if (sinceRethink + running < MAX_REVIEW_ROUNDS) return undefined;
  if (running > 0)
    return "Two reviews of this are out, and at least one is still running. Read its result before you start another.";
  return rethink !== undefined && rethink !== lastRethink ? undefined : rethinkFirst(where);
}

const IN_THE_TASK = "in the task";
const IN_A_FINISH_LINE = "in a new finish line that starts at round 1";

/** `except` is a reviewer about to start again, whose own round must not count twice. */
export const plainReviewRefusal = (
  threadId: ThreadId,
  records: ReviewRecords,
  request?: Prompted,
  except?: ThreadId,
) =>
  loopRefusal(
    unacceptedReviews(threadId, records, PLAIN, except),
    request && rethinkOf(request),
    IN_THE_TASK,
  );

export const gitReviewRefusal = (
  threadId: ThreadId,
  records: ReviewRecords,
  review: Pick<ResolvedGitReview, "checkout" | "baseSha" | "anchorPath" | "statesRethink">,
) =>
  loopRefusal(
    unacceptedReviews(threadId, records, loopOfCommits(review)),
    review.statesRethink ? review.anchorPath : undefined,
    IN_A_FINISH_LINE,
  );

/** What to add to a review's answer when it is the one that calls for a rethink, or for the user. */
export function rethinkNotice(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  answered: OrchestrationV2Subagent,
): string | undefined {
  const child = subagents.filter((task) => task.childThreadId === answered.childThreadId);
  const loop = child.map(loopOf).find((found) => found !== undefined);
  if (loop === undefined || !isUnaccepted(answered)) return undefined;
  const { inARow, sinceRethink } = unacceptedReviews(
    threadId,
    { messages, subagents: subagents.map((task) => (task.id === answered.id ? answered : task)) },
    loop,
  );
  if (inARow >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
  return sinceRethink < MAX_REVIEW_ROUNDS
    ? undefined
    : rethinkFirst(loop === PLAIN ? IN_THE_TASK : IN_A_FINISH_LINE);
}

/** Why an agent's message may not start this reviewer again, or undefined when it may. */
export function followUpRefusal(
  threadId: ThreadId,
  records: ReviewRecords,
  child: ThreadId,
): string | undefined {
  const tasks = tasksByChild(threadId, records.subagents).get(child) ?? [];
  if (tasks.some(isActive))
    return "This reviewer is still working, so a message cannot start it again. Wait for it to finish, or cancel it.";
  // The proposal gate reads a reviewer's first answer only, so a later one would be a round it misses.
  if (tasks.some(isProposalReview))
    return "Only the first answer of a proposal review counts, so a message cannot start it again. Ask for a new `proposalReview`.";
  const recent = sinceUserWrote(threadId, records.messages, tasks);
  // An acceptance settles its round too. One that no longer counts can be confirmed.
  const hasVerdict = recent.some((task) => {
    const verdict = parseVerdict(task.result);
    return verdict !== null && !(verdict === "ACCEPT" && isUnaccepted(task));
  });
  if (hasVerdict || recent.filter(isUnaccepted).length >= MAX_REVIEW_ROUNDS)
    return "This reviewer has had its round, so a message cannot start it again. Ask for a new review if a round is left, or take the open findings to the user. Once they reply in the thread that asked for it, this reviewer can go on.";
  return tasks.some(isPlainReview)
    ? plainReviewRefusal(threadId, records, undefined, child)
    : undefined;
}
