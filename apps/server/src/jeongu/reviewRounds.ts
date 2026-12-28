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

/** When the user last wrote in the thread, or 0. */
const userWroteAt = (threadId: ThreadId, messages: ReviewRecords["messages"]) =>
  messages.reduce(
    (latest, message) =>
      message.threadId === threadId &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined
        ? Math.max(latest, DateTime.toEpochMillis(message.createdAt))
        : latest,
    0,
  );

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

type Counted = NonNullable<OrchestrationV2Subagent["unacceptedReviews"]>;

/**
 * Where a loop stands: what its last answer recorded, unless the user wrote after it. Counting the
 * tasks again instead would change with them, as work that an old answer left open still ends.
 */
function standingOf(threadId: ThreadId, { subagents, messages }: ReviewRecords, loop: string) {
  const children = new Set(
    subagents.filter((task) => loopOf(task) === loop).map((task) => task.childThreadId),
  );
  const tasks = subagents.filter(
    (task) => task.threadId === threadId && children.has(task.childThreadId),
  );
  let at = userWroteAt(threadId, messages);
  let [total, sinceRethink] = [0, 0];
  for (const { unacceptedReviews: counted } of tasks) {
    if (counted === undefined || Date.parse(counted.at) < at) continue;
    at = Date.parse(counted.at);
    ({ total, sinceRethink } = counted);
  }
  return {
    total,
    sinceRethink,
    // An acceptance is not counted, so still out, until the work it left open has ended.
    running: tasks.filter((task) => isActive(task) && task.unacceptedReviews === undefined).length,
    /** A rethink counts once, however many reviews repeat it. */
    isNewRethink: (rethink: string | undefined, before = Infinity) =>
      rethink !== undefined &&
      !tasks.some((task) => startOf(task) < before && rethinkOf(task) === rethink),
  };
}

const IN_THE_TASK = "in the task";
const IN_A_FINISH_LINE = "in a new finish line that starts at round 1";

/** What to record on a review's answer and tell the agent that asked, once the answer is settled. */
export function countAnswer(
  threadId: ThreadId,
  records: ReviewRecords,
  answered: OrchestrationV2Subagent,
  now: DateTime.Utc,
): { readonly counted: Counted; readonly notice?: string } | undefined {
  const at = DateTime.formatIso(now);
  const own = records.subagents.filter((task) => task.childThreadId === answered.childThreadId);
  const loop = own.map(loopOf).find((found) => found !== undefined);
  const verdict = parseVerdict(answered.result);
  // Without a verdict only a finished plain review counts, and an acceptance waits for its open work.
  if (loop === undefined || (verdict === null && (loop !== PLAIN || !isUnaccepted(answered))))
    return undefined;
  if (verdict === "ACCEPT" && answered.outstandingWork?.state === "pending") return undefined;
  if (verdict === "ACCEPT" && !isUnaccepted(answered))
    return { counted: { total: 0, sinceRethink: 0, at } };
  const { total, sinceRethink, isNewRethink } = standingOf(threadId, records, loop);
  // A verdict asked for after an answer without one belongs to the same review.
  const since = userWroteAt(threadId, records.messages);
  const isSameReview = own.some(
    ({ unacceptedReviews: before }) =>
      before !== undefined && before.total > 0 && Date.parse(before.at) >= since,
  );
  const counted = isSameReview
    ? { total, sinceRethink, at }
    : {
        total: total + 1,
        sinceRethink: isNewRethink(rethinkOf(answered), startOf(answered)) ? 1 : sinceRethink + 1,
        at,
      };
  if (counted.total >= MAX_UNACCEPTED_REVIEWS) return { counted, notice: TAKE_TO_USER };
  if (counted.sinceRethink < MAX_REVIEW_ROUNDS) return { counted };
  return { counted, notice: rethinkFirst(loop === PLAIN ? IN_THE_TASK : IN_A_FINISH_LINE) };
}

/** Why another review of this loop may not start, or undefined when it may. */
function loopRefusal(
  { total, sinceRethink, running, isNewRethink }: ReturnType<typeof standingOf>,
  rethink: string | undefined,
  where: string,
): string | undefined {
  if (total >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
  if (sinceRethink + running < MAX_REVIEW_ROUNDS) return undefined;
  if (running > 0)
    return "Two reviews of this are out, and at least one is still running. Read its result before you start another.";
  return isNewRethink(rethink) ? undefined : rethinkFirst(where);
}

export const plainReviewRefusal = (
  threadId: ThreadId,
  records: ReviewRecords,
  request?: Prompted,
) => loopRefusal(standingOf(threadId, records, PLAIN), request && rethinkOf(request), IN_THE_TASK);

export const gitReviewRefusal = (
  threadId: ThreadId,
  records: ReviewRecords,
  review: Pick<ResolvedGitReview, "checkout" | "baseSha" | "anchorPath" | "statesRethink">,
) =>
  loopRefusal(
    standingOf(threadId, records, loopOfCommits(review)),
    review.statesRethink ? review.anchorPath : undefined,
    IN_A_FINISH_LINE,
  );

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
  const since = userWroteAt(threadId, records.messages);
  const recent = tasks.filter(
    ({ completedAt, updatedAt }) => DateTime.toEpochMillis(completedAt ?? updatedAt) >= since,
  );
  // An acceptance settles its round too. One that no longer counts can be confirmed.
  const hasVerdict = recent.some((task) => {
    const verdict = parseVerdict(task.result);
    return verdict !== null && !(verdict === "ACCEPT" && isUnaccepted(task));
  });
  if (hasVerdict || recent.filter(isUnaccepted).length >= MAX_REVIEW_ROUNDS)
    return "This reviewer has had its round, so a message cannot start it again. Ask for a new review if a round is left, or take the open findings to the user. Once they reply in the thread that asked for it, this reviewer can go on.";
  // Asking for a missing verdict adds no round. Starting a reviewer from before the reply does.
  return recent.length === 0 && tasks.some(isPlainReview)
    ? plainReviewRefusal(threadId, records)
    : undefined;
}
