// What a thread's delegated reviews on this machine add up to. A reviewer is one child thread. A
// message that starts it again belongs to the same review, so no send buys a round.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { PLAIN_REVIEW_FORMAT, premiseCheckOf, taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { readServerReviewBrief, type ResolvedGitReview } from "../mcp/gitReviewBrief.ts";
import { type ProposalReviewBrief, readProposalReviewBrief } from "../mcp/proposalReviewBrief.ts";
import { parseVerdict } from "../orchestration-v2/ProposalGate.ts";
import { normalizeWorkspacePath } from "./handoffIntegrity.ts";
import { MAX_REVIEW_ROUNDS, type ReviewTarget } from "./reviewTransfer.ts";

const MAX_UNACCEPTED_REVIEWS = 6;

const RETHINK_FIRST =
  "Two reviews in a row were not accepted. Before you edit anything else, stop and rethink the whole task, with the engineering-principles skill if you have it. Name what both attempts assumed, find an observation that would prove it wrong, and make it. Then change course, shrink the job, or stay if the evidence supports that, and go on without asking. The next review says so under `## Premise check`, with `Assumed:`, `Alternative:` and `Why stay/pivot:`: in the task, for `gitReview` in a new finish line that starts at round 1, or for `proposalReview` in a new blind draft (no `priorDraftPath`). Go to the user only if no tested idea is left, a reason you already found comes back, or the new course leaves what they approved.";
const TAKE_TO_USER =
  "Six reviews in a row were not accepted. Stop here and take the open findings to the user, with what you assumed and tested. The next review can start once they reply in this thread.";

type Tasks = ReadonlyArray<OrchestrationV2Subagent>;
type Prompted = Pick<OrchestrationV2Subagent, "prompt">;

/** What the thread that asked for the reviews holds: its tasks, and its user messages. */
type ReviewMessage = Pick<
  OrchestrationV2ConversationMessage,
  "threadId" | "createdBy" | "scheduledTaskId" | "context" | "createdAt"
>;
interface ReviewRecords {
  readonly subagents: Tasks;
  readonly messages: ReadonlyArray<ReviewMessage>;
}

const IMPLEMENTATION_START = taskPrompt({ role: "implementation", task: "" });

export const isPlainReview = ({ prompt }: Prompted) =>
  prompt.endsWith(PLAIN_REVIEW_FORMAT) && !prompt.startsWith(IMPLEMENTATION_START);

const isProposalReview = ({ prompt }: Prompted) => readProposalReviewBrief(prompt) !== undefined;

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

/** When the user last wrote in the thread, or 0. */
const userWroteAt = (threadId: ThreadId, messages: ReviewRecords["messages"]) =>
  messages.reduce(
    (latest, message) =>
      message.threadId === threadId &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      message.context?.guest === undefined
        ? Math.max(latest, DateTime.toEpochMillis(message.createdAt))
        : latest,
    0,
  );

/** An acceptance counts once the work it left open has ended well. */
const isAccepted = ({ result, outstandingWork }: OrchestrationV2Subagent) =>
  parseVerdict(result) === "ACCEPT" &&
  (outstandingWork === undefined || outstandingWork.state === "completed");

/** What settles a review: its last verdict. Without one there was no round, so it can be asked for. */
const answerOf = (tasks: Tasks) => tasks.findLast(({ result }) => parseVerdict(result) !== null);

type Commits = Pick<ReviewTarget, "checkout" | "baseSha">;
const loopOfCommits = ({ checkout, baseSha }: Commits) =>
  `${normalizeWorkspacePath(checkout) ?? checkout}|${baseSha}`;

/** What a review goes round about: the same commits, or for plain reviews the whole thread. */
function loopOf(task: Prompted): string | undefined {
  const brief = readServerReviewBrief(task.prompt);
  return brief !== undefined ? loopOfCommits(brief) : isPlainReview(task) ? "plain" : undefined;
}

/** The reviews of a loop by their tasks, oldest first. Only one runs at a time, so they never overlap. */
const reviewsOf = (threadId: ThreadId, subagents: Tasks, loop: string) =>
  [...tasksByChild(threadId, subagents)].flatMap(([child, tasks]) =>
    child !== null && tasks[0] !== undefined && loopOf(tasks[0]) === loop ? [tasks] : [],
  );

const rethinkOf = ({ prompt }: Prompted) =>
  readServerReviewBrief(prompt)?.rethink ?? premiseCheckOf(prompt);

interface ReviewRequest {
  readonly loop: string;
  readonly rethink: string | undefined;
  readonly proposal?: ProposalReviewBrief | undefined;
}
export const proposalReviewRequest = (proposal: ProposalReviewBrief): ReviewRequest => ({
  loop: "proposal",
  rethink: proposal.rethink,
  proposal,
});
export function reviewRequestOf(task: Prompted): ReviewRequest | undefined {
  const proposal = readProposalReviewBrief(task.prompt);
  if (proposal !== undefined) return proposalReviewRequest(proposal);
  const loop = loopOf(task);
  return loop === undefined ? undefined : { loop, rethink: rethinkOf(task) };
}
export const gitReviewRequest = (
  review: Pick<ResolvedGitReview, "checkout" | "baseSha" | "rethink">,
): ReviewRequest => ({ loop: loopOfCommits(review), rethink: review.rethink });

type Round = NonNullable<OrchestrationV2Subagent["reviewRound"]>;
const FIRST: Round = { inARow: 1, sinceRethink: 1 };

const settledAnswerOf = (tasks: Tasks) =>
  tasks.findLast((task) => !isActive(task) && parseVerdict(task.result) !== null);
const startedAfter = (start: number, prev: readonly [number, number]) =>
  start > prev[1] || (start === prev[1] && prev[1] > prev[0]);
const briefsConnected = (a: ProposalReviewBrief, b: ProposalReviewBrief) =>
  a.sha256 === b.sha256 ||
  a.sha256 === b.priorSha256 ||
  b.sha256 === a.priorSha256 ||
  (a.canonPath !== null && a.canonPath === b.canonPath);

function proposalState(threadId: ThreadId, { subagents, messages }: ReviewRecords) {
  const ownerAt = userWroteAt(threadId, messages);
  const usedRethinks = new Set<string>();
  const raw = [...tasksByChild(threadId, subagents)].flatMap(([child, tasks]) => {
    const first = tasks[0];
    const brief = child && first ? readProposalReviewBrief(first.prompt) : undefined;
    if (!brief) return [];
    if (tasks.some(isActive) && brief.rethink) usedRethinks.add(brief.rethink);
    const answer = settledAnswerOf(tasks);
    if (!answer) return [];
    if (endOf(answer) > ownerAt && brief.rethink) usedRethinks.add(brief.rethink);
    return [{ first: first!, answer, brief }];
  });
  const parent = raw.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  raw.forEach((a, i) => {
    for (let j = i + 1; j < raw.length; j++)
      if (briefsConnected(a.brief, raw[j]!.brief)) parent[find(j)] = find(i);
  });
  const entries = raw.map((entry, i) => ({ ...entry, lineage: find(i) }));
  const counts = new Map<number, number>();
  const postOwner: Array<(typeof entries)[number]> = [];
  for (const entry of entries) {
    if (endOf(entry.answer) > ownerAt) postOwner.push(entry);
    else if (!isAccepted(entry.answer))
      counts.set(entry.lineage, (counts.get(entry.lineage) ?? 0) + 1);
  }
  postOwner.sort(
    (a, b) => endOf(a.answer) - endOf(b.answer) || startOf(a.first) - startOf(b.first),
  );
  let waves = 0;
  let last: readonly [number, number] | undefined;
  let exhausted: readonly [number, number] | undefined;
  const rethoughtAt = new Map<number, number>();
  for (const { first, answer, brief, lineage } of postOwner) {
    const [start, end] = [startOf(first), endOf(answer)];
    if (!brief.priorSha256 && brief.rethink)
      rethoughtAt.set(lineage, Math.max(rethoughtAt.get(lineage) ?? -Infinity, start));
    if (isAccepted(answer)) {
      const rs = rethoughtAt.get(lineage);
      if (
        waves < MAX_UNACCEPTED_REVIEWS &&
        (!exhausted || (rs !== undefined && startedAfter(rs, exhausted)))
      )
        [waves, last, exhausted] = [0, undefined, undefined];
      continue;
    }
    const count = (counts.get(lineage) ?? 0) + 1;
    counts.set(lineage, count);
    if (!last || startedAfter(start, last)) [waves, last] = [waves + 1, [start, end]];
    if (count >= MAX_REVIEW_ROUNDS)
      exhausted = [exhausted && end === exhausted[1] ? Math.max(exhausted[0], start) : start, end];
  }
  return { ownerAt, entries, counts, waves, exhausted, usedRethinks };
}

/** A review keeps the round it started as, unless the user wrote in the thread since. */
const roundOf = (threadId: ThreadId, messages: ReviewRecords["messages"], review: Tasks) =>
  userWroteAt(threadId, messages) >= startOf(review[0]!) ? FIRST : review[0]!.reviewRound;

/** The round a requested review would be, or why it may not start. */
export function nextReviewRound(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  { loop, rethink, proposal }: ReviewRequest,
): Round | string {
  if (proposal !== undefined) {
    const s = proposalState(threadId, { subagents, messages });
    if (s.waves >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
    const needsRethink =
      s.exhausted &&
      !proposal.priorSha256 &&
      (!proposal.rethink || s.usedRethinks.has(proposal.rethink));
    if (needsRethink) return RETHINK_FIRST;
    const prior = s.entries.reduce(
      (max, { brief, lineage }) =>
        briefsConnected(brief, proposal) ? Math.max(max, s.counts.get(lineage) ?? 0) : max,
      0,
    );
    return { inARow: s.waves + 1, sinceRethink: prior + 1 };
  }
  const reviews = reviewsOf(threadId, subagents, loop);
  if (reviews.some((tasks) => tasks.some(isActive)))
    return "Another review of this is still running. Read its result, or cancel it, before you start the next.";
  // A review that ended without an answer was no round.
  const answered = reviews.filter((tasks) => answerOf(tasks) !== undefined);
  const last = answered.at(-1);
  const answer = last && answerOf(last);
  const round = last && roundOf(threadId, messages, last);
  if (
    answer === undefined ||
    round === undefined ||
    isAccepted(answer) ||
    userWroteAt(threadId, messages) >= endOf(answer)
  )
    return FIRST;
  if (round.inARow >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
  const isNew =
    rethink !== undefined && !answered.some(([first]) => first && rethinkOf(first) === rethink);
  if (round.sinceRethink >= MAX_REVIEW_ROUNDS && !isNew) return RETHINK_FIRST;
  return { inARow: round.inARow + 1, sinceRethink: isNew ? 1 : round.sinceRethink + 1 };
}

/** Whether a recorded answer ends with what `reviewNotice` adds, which its own thread lacks. */
export const carriesReviewNotice = (result: string | null): boolean =>
  result !== null && (result.includes(RETHINK_FIRST) || result.includes(TAKE_TO_USER));

/** What a review's answer has to tell the agent that asked for it. */
export function reviewNotice(
  threadId: ThreadId,
  { subagents, messages }: ReviewRecords,
  answered: OrchestrationV2Subagent,
): string | undefined {
  const review = tasksByChild(threadId, subagents)
    .get(answered.childThreadId)
    ?.map((task) => (task.id === answered.id ? answered : task));
  if (review?.[0] && isProposalReview(review[0])) {
    if (isActive(answered) || settledAnswerOf(review)?.id !== answered.id || isAccepted(answered))
      return undefined;
    const updated = subagents.map((task) => (task.id === answered.id ? answered : task));
    const s = proposalState(threadId, { subagents: updated, messages });
    if (endOf(answered) <= s.ownerAt) return undefined;
    if (s.waves >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
    const hit = s.entries.find(({ answer }) => answer.id === answered.id);
    return hit && (s.counts.get(hit.lineage) ?? 0) >= MAX_REVIEW_ROUNDS ? RETHINK_FIRST : undefined;
  }
  const loop = review?.[0] && loopOf(review[0]);
  if (
    review === undefined ||
    loop === undefined ||
    reviewsOf(threadId, subagents, loop).at(-1)?.[0]?.id !== review[0]?.id ||
    answerOf(review)?.id !== answered.id ||
    isAccepted(answered) ||
    (parseVerdict(answered.result) === "ACCEPT" && answered.outstandingWork?.state === "pending")
  )
    return undefined;
  const { inARow, sinceRethink } = roundOf(threadId, messages, review) ?? FIRST;
  if (inARow >= MAX_UNACCEPTED_REVIEWS) return TAKE_TO_USER;
  return sinceRethink >= MAX_REVIEW_ROUNDS ? RETHINK_FIRST : undefined;
}

/**
 * Why an agent's message may not start this reviewer again, or undefined when it may. A message can
 * only ask the newest reviewer for a verdict that never came. The user may always go on.
 */
export function followUpRefusal(
  threadId: ThreadId,
  subagents: Tasks,
  child: ThreadId,
): string | undefined {
  const tasks = tasksByChild(threadId, subagents).get(child) ?? [];
  if (tasks.some(isActive))
    return "This reviewer is still working, so a message cannot start it again. Wait for it to finish, or cancel it.";
  // The proposal gate reads a reviewer's first answer only, so a later one would be a round it misses.
  if (tasks.some(isProposalReview))
    return "Only the first answer of a proposal review counts, so a message cannot start it again. Ask for a new `proposalReview`.";
  const loop = tasks[0] && loopOf(tasks[0]);
  const isNewest =
    loop === undefined || reviewsOf(threadId, subagents, loop).at(-1)?.[0]?.id === tasks[0]?.id;
  return !isNewest ||
    tasks.some(({ result }) => parseVerdict(result) !== null) ||
    tasks.filter(({ status }) => status === "completed").length >= MAX_REVIEW_ROUNDS
    ? "This reviewer has had its round, so a message cannot start it again. Ask for a new review."
    : undefined;
}
