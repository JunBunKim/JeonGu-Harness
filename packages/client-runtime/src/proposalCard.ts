import type { CommandId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProposalCard } from "@t3tools/contracts/orchestrationV2";
import type {
  ProposalCardAnswerInput,
  ProposalCardListStaleResult,
  StaleProposalCard,
} from "@t3tools/contracts/proposalCard";
import type { ServerConfig } from "@t3tools/contracts/server";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { thrownErrorMessage } from "./errors/index.ts";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";

type ProposalGate = OrchestrationV2ProposalCard["gate"];

export type ProposalGateTone = "success" | "warning" | "error" | "info" | "outline";

type GateStatus = { readonly label: string; readonly tone: ProposalGateTone };

const FAMILY_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
export const familyList = (families: ReadonlyArray<string>): string =>
  families.map((family) => FAMILY_NAMES[family] ?? family).join(", ");

const UNREVIEWED: GateStatus = { label: msg("Unreviewed"), tone: "outline" };

const GATE: ReadonlyMap<string, GateStatus> = new Map([
  ["READY", { label: msg("Reviewed & accepted"), tone: "success" }],
  ["SPLIT", { label: msg("Disputed (2 rounds)"), tone: "warning" }],
  ["NO_REVIEW", UNREVIEWED],
  ["SAME_FAMILY", { label: msg("Same-family only"), tone: "warning" }],
  ["REVIEW_RUNNING", { label: msg("Review running"), tone: "info" }],
  ["CHANGES_NEED_CONFIRMATION", { label: msg("Changes pending"), tone: "warning" }],
  ["REVIEW_REJECTED", { label: msg("Rejected"), tone: "error" }],
  ["MISSING_VERDICT_LINE", { label: msg("Review failed / missing verdict"), tone: "warning" }],
  ["DB_UNAVAILABLE", { label: msg("Unreviewed: review database unavailable"), tone: "error" }],
]);

/** The review badge for a card's exact text. A code this build does not know reads as unreviewed. */
export function proposalGateStatus(gate: ProposalGate, resolve: M = mSource): GateStatus {
  const status = GATE.get(gate.code) ?? UNREVIEWED;
  const freshContext = gate.reviewMode === "fresh-context";
  if (gate.code === "SPLIT" && freshContext) {
    return {
      ...status,
      label: resolve(msg("Disputed (2 rounds · fresh-context, same family)")),
    };
  }
  if (gate.code !== "READY") return { label: resolve(status.label), tone: status.tone };
  const families = familyList(gate.families);
  if (freshContext) {
    const label =
      families === ""
        ? resolve(msg("Fresh-context review (same family)"))
        : resolve(msg`Fresh-context review (same family · ${{ families }})`);
    return { label, tone: "info" };
  }
  return {
    label:
      families === ""
        ? resolve(status.label)
        : resolve(msg`Reviewed & accepted by ${{ families }}`),
    tone: status.tone,
  };
}

const WHERE_IT_WORKS = {
  built_in: msg("Where it works: Built in"),
  only_where_set_up: msg("Where it works: Only where set up"),
  nothing_automatic: msg("Where it works: Nothing automatic"),
} as const;

/** The accepted reviewer's reading of where the change works. For the user to weigh, never a lock. */
export function proposalWhereItWorks(gate: ProposalGate, resolve: M = mSource) {
  const answer = gate.whereItWorks;
  // A split passes the gate without an accepted review.
  if (!gate.ok || gate.code === "SPLIT" || answer === undefined) return null;
  if (answer.status === "missing") {
    return {
      status: "missing" as const,
      label: resolve(msg("The reviewer didn't say where this works.")),
    };
  }
  return {
    status: "reported" as const,
    label: resolve(WHERE_IT_WORKS[answer.scope]),
    summary: answer.summary,
    reviewer: resolve(msg`Reviewer: ${{ model: answer.reviewerModel }}`),
  };
}

export interface ProposalCardDisplayInput {
  readonly card: OrchestrationV2ProposalCard;
  /** Inherited by a fork: only the thread that proposed it can answer it. */
  readonly isInherited: boolean;
  /** `ServerConfig.proposalTypedReplies`: the server can record Close. */
  readonly serverSupportsTypedReplies: boolean;
  readonly isConnected: boolean;
  readonly canOperate: boolean;
  readonly formatTime: (iso: string) => string;
  /** The user's message that answered the card; absent for a button or an unloaded message. */
  readonly typedText?: string | null;
}

/** What the user typed: attachments by name, without Claude's effort prefix or the reply chip. */
const typedWords = (text: string) =>
  replaceComposerContextReferences(text.replace(/^Ultrathink:\s*/i, ""), ({ kind, label }) =>
    kind === "response" ? "" : label,
  ).trim();

function decisionLabel({ card, formatTime }: ProposalCardDisplayInput, resolve: M): string {
  if (card.decision === "closed") {
    const closedAt = card.decidedAt && formatTime(card.decidedAt);
    return closedAt ? resolve(msg`Closed · ${{ time: closedAt }}`) : resolve(msg("Closed"));
  }
  if (card.decision === "changes_requested") return resolve(msg("Changes requested"));
  if (card.decision !== "approved") return resolve(msg("Answered"));
  return card.approvedWithoutAcceptedReview
    ? resolve(msg("Approved without accepted review"))
    : resolve(msg("Approved"));
}

export function resolveProposalCardDisplay(input: ProposalCardDisplayInput, resolve: M = mSource) {
  const { card, isInherited } = input;
  const isPending = card.decision === "pending";
  const words = isPending ? "" : typedWords(input.typedText ?? "");
  const typed = words ? resolve(msg`You typed: ${{ words }}`) : "";
  const showActions = isPending && !isInherited;
  // Permission is unknown while disconnected, so the connection is named first.
  const blockedReason = isInherited
    ? resolve(msg("Waiting in the original thread"))
    : !input.isConnected
      ? resolve(msg("Reconnect to answer"))
      : !input.canOperate
        ? resolve(msg("Only someone who can run agents on this machine can answer it."))
        : null;
  const canAnswer = showActions && blockedReason === null;
  const showClose = showActions && input.serverSupportsTypedReplies;
  const decision = isPending ? null : decisionLabel(input, resolve);
  return {
    showActions,
    canApprove: canAnswer && card.gate.ok,
    canRequestChanges: canAnswer,
    showClose,
    canClose: canAnswer && showClose,
    /** Why a waiting card takes no answer here at all. */
    disabledReason: isPending ? blockedReason : null,
    /** Why Approve alone is locked. The gate's own line is written for agents, so it is not shown. */
    approveLockReason:
      canAnswer && !card.gate.ok
        ? resolve(
            msg(
              "T3 found no accepted cross-family review for this exact text, so plain Approve is locked.",
            ),
          )
        : null,
    /** The answer an answered card collapses to, on one line. */
    answered:
      decision === null
        ? null
        : words
          ? resolve(msg`${{ decision }}. You typed: ${{ words: words.replace(/\s+/g, " ") }}`)
          : decision,
    /** The typed words in full, for the opened card. */
    typed: typed || null,
    shouldPollRefresh: canAnswer && card.gate.code === "REVIEW_RUNNING",
  };
}

export type ProposalCardDisplay = ReturnType<typeof resolveProposalCardDisplay>;

/** Sends one press, then its note once the answer is saved. Returns the error to show, or null. */
export async function submitProposalAnswer(input: {
  /** Null once the card is answered: only a note left over from an unconfirmed press is sent. */
  readonly answer: (() => Promise<AtomCommandResult<unknown, unknown>>) | null;
  readonly note: string | null;
  /** The answer has no note field: its message asks the agent to wait for this one. */
  readonly sendNote: (text: string) => Promise<unknown>;
  readonly resolve?: M;
}): Promise<string | null> {
  const resolve = input.resolve ?? mSource;
  const result = await input.answer?.();
  if (result?._tag === "Failure") {
    if (isAtomCommandOutcomeUnknown(result)) {
      return resolve(
        msg("Couldn't confirm before the connection dropped. Check this card once reconnected."),
      );
    }
    const error = squashAtomCommandFailure(result);
    return (
      thrownErrorMessage(error, input.resolve) ?? resolve(msg("Could not record your answer."))
    );
  }
  const text = input.note?.trim();
  if (!text) return null;
  return input.sendNote(text).then(
    () => null,
    () => resolve(msg("Your note was not sent. Try again.")),
  );
}

export const STALE_PROPOSAL_CARDS_COPY = {
  title: msg("Stale proposal cards"),
  description: msg(
    "Pending proposal cards in open threads that had a later human reply. Uncheck any card that is still live before closing.",
  ),
  loading: msg("Checking stale proposal cards…"),
  empty: msg("No stale proposal cards."),
  refresh: msg("Refresh"),
  readOnly: msg("Only someone who can run agents on this machine can close proposal cards."),
} as const;

export function supportsStaleProposalCards(
  config: Pick<ServerConfig, "proposalStaleList" | "proposalTypedReplies"> | null | undefined,
): boolean {
  return config?.proposalStaleList === true && config.proposalTypedReplies === true;
}

export function selectedStaleProposalCards(
  items: ReadonlyArray<StaleProposalCard>,
  excludedIds: ReadonlySet<TurnItemId>,
): ReadonlyArray<StaleProposalCard> {
  return items.filter((item) => !excludedIds.has(item.turnItemId));
}

export function toggleStaleProposalCardExclusion(
  excludedIds: ReadonlySet<TurnItemId>,
  turnItemId: TurnItemId,
): ReadonlySet<TurnItemId> {
  const next = new Set(excludedIds);
  if (next.has(turnItemId)) next.delete(turnItemId);
  else next.add(turnItemId);
  return next;
}

export function staleProposalCardTitles(item: StaleProposalCard, resolve: M = mSource) {
  return {
    cardTitle: item.cardTitle.trim() || resolve(msg("Untitled proposal")),
    threadTitle: item.threadTitle.trim() || resolve(msg("Untitled thread")),
  };
}

export function staleProposalCloseButtonLabel(
  selectedCount: number,
  closing: boolean,
  resolve: M = mSource,
): string {
  return closing
    ? resolve(msg("Closing…"))
    : resolve(msg`Close selected (${{ count: selectedCount }})`);
}

export function readStaleProposalCardsQuery(
  result: AsyncResult.AsyncResult<ProposalCardListStaleResult, unknown>,
  resolve: M = mSource,
): {
  readonly items: ReadonlyArray<StaleProposalCard> | null;
  readonly loading: boolean;
  readonly error: string | null;
} {
  const items = Option.getOrNull(AsyncResult.value(result))?.items ?? null;
  const error =
    result._tag === "Failure" && !isAtomCommandInterrupted(result)
      ? (thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
        resolve(msg("Could not load stale proposal cards.")))
      : null;
  return { items, loading: result.waiting || result._tag === "Initial", error };
}

export interface StaleProposalCloseOutcome {
  readonly closed: number;
  readonly alreadyClosed: number;
  readonly failed: number;
  readonly tone: "success" | "error";
  readonly message: string;
}

function isAlreadyAnsweredError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly _tag?: unknown; readonly reason?: unknown };
  return record._tag === "ProposalCardAnswerError" && record.reason === "already_answered";
}

/** Closes only the checked stale cards via the existing per-card Close path. */
export async function closeStaleProposalCards(input: {
  readonly items: ReadonlyArray<StaleProposalCard>;
  readonly excludedIds: ReadonlySet<TurnItemId>;
  readonly closeCard: (
    request: ProposalCardAnswerInput & { readonly commandId: CommandId },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly createCommandId: () => CommandId;
  readonly resolve?: M;
}): Promise<StaleProposalCloseOutcome> {
  const resolve = input.resolve ?? mSource;
  const selected = selectedStaleProposalCards(input.items, input.excludedIds);
  if (selected.length === 0) {
    return {
      closed: 0,
      alreadyClosed: 0,
      failed: 0,
      tone: "success",
      message: resolve(msg("No stale proposal cards selected.")),
    };
  }
  let closed = 0;
  let alreadyClosed = 0;
  let failed = 0;
  let firstError: string | null = null;
  for (const item of selected) {
    const result = await input.closeCard({
      threadId: item.threadId,
      turnItemId: item.turnItemId,
      answer: "close",
      commandId: input.createCommandId(),
    });
    if (result._tag === "Success") {
      closed += 1;
      continue;
    }
    if (isAtomCommandOutcomeUnknown(result)) {
      failed += 1;
      firstError ??= resolve(
        msg("Couldn't confirm before the connection dropped. Refresh and check again."),
      );
      continue;
    }
    const error = squashAtomCommandFailure(result);
    if (isAlreadyAnsweredError(error)) {
      alreadyClosed += 1;
      continue;
    }
    failed += 1;
    firstError ??=
      thrownErrorMessage(error, input.resolve) ??
      resolve(msg("Could not close one or more proposal cards."));
  }
  if (failed === 0) {
    const message =
      alreadyClosed === 0
        ? resolve(
            msg`${plural(
              { count: closed },
              {
                one: part`Closed ${{ count: closed }} proposal card.`,
                other: part`Closed ${{ count: closed }} proposal cards.`,
              },
            )}`,
          )
        : closed === 0
          ? resolve(
              msg`${plural(
                { count: alreadyClosed },
                {
                  one: part`${{ count: alreadyClosed }} proposal card was already closed.`,
                  other: part`${{ count: alreadyClosed }} proposal cards were already closed.`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { count: closed },
                {
                  one: part`Closed ${{ count: closed }} proposal card (${{ alreadyClosed }} already closed).`,
                  other: part`Closed ${{ count: closed }} proposal cards (${{ alreadyClosed }} already closed).`,
                },
              )}`,
            );
    return { closed, alreadyClosed, failed, tone: "success", message };
  }
  const resolved = closed + alreadyClosed;
  const prefix =
    resolved > 0
      ? resolve(msg`Closed ${{ resolved }}, failed ${{ failed }}.`)
      : resolve(
          msg`${plural(
            { count: failed },
            {
              one: part`Failed to close ${{ count: failed }} proposal card.`,
              other: part`Failed to close ${{ count: failed }} proposal cards.`,
            },
          )}`,
        );
  return {
    closed,
    alreadyClosed,
    failed,
    tone: "error",
    message: firstError ? `${prefix} ${firstError}` : prefix,
  };
}
