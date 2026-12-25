/* oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */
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
import type { M } from "gt-i18n";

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

const UNREVIEWED: GateStatus = { label: "Unreviewed", tone: "outline" };

const GATE: ReadonlyMap<string, GateStatus> = new Map([
  ["READY", { label: "Reviewed & accepted", tone: "success" }],
  ["SPLIT", { label: "Disputed (2 rounds)", tone: "warning" }],
  ["NO_REVIEW", UNREVIEWED],
  ["SAME_FAMILY", { label: "Same-family only", tone: "warning" }],
  ["REVIEW_RUNNING", { label: "Review running", tone: "info" }],
  ["CHANGES_NEED_CONFIRMATION", { label: "Changes pending", tone: "warning" }],
  ["REVIEW_REJECTED", { label: "Rejected", tone: "error" }],
  ["MISSING_VERDICT_LINE", { label: "Review failed / missing verdict", tone: "warning" }],
  ["DB_UNAVAILABLE", { label: "Unreviewed: review database unavailable", tone: "error" }],
]);

/** The review badge for a card's exact text. A code this build does not know reads as unreviewed. */
export function proposalGateStatus(gate: ProposalGate): GateStatus {
  const status = GATE.get(gate.code) ?? UNREVIEWED;
  const freshContext = gate.reviewMode === "fresh-context";
  if (gate.code === "SPLIT" && freshContext) {
    return { ...status, label: "Disputed (2 rounds · fresh-context, same family)" };
  }
  if (gate.code !== "READY") return status;
  const families = familyList(gate.families);
  if (freshContext) {
    const detail = families === "" ? "same family" : `same family · ${families}`;
    return { label: `Fresh-context review (${detail})`, tone: "info" };
  }
  return families === "" ? status : { ...status, label: `${status.label} by ${families}` };
}

const WHERE_IT_WORKS = {
  built_in: "Built in",
  only_where_set_up: "Only where set up",
  nothing_automatic: "Nothing automatic",
} as const;

/** The accepted reviewer's reading of where the change works. For the user to weigh, never a lock. */
export function proposalWhereItWorks(gate: ProposalGate) {
  const answer = gate.whereItWorks;
  // A split passes the gate without an accepted review.
  if (!gate.ok || gate.code === "SPLIT" || answer === undefined) return null;
  if (answer.status === "missing") {
    return { status: "missing" as const, label: "The reviewer didn't say where this works." };
  }
  return {
    status: "reported" as const,
    label: `Where it works: ${WHERE_IT_WORKS[answer.scope]}`,
    summary: answer.summary,
    reviewer: `Reviewer: ${answer.reviewerModel}`,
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

function decisionLabel({ card, formatTime }: ProposalCardDisplayInput): string {
  if (card.decision === "closed") {
    const closedAt = card.decidedAt && formatTime(card.decidedAt);
    return closedAt ? `Closed · ${closedAt}` : "Closed";
  }
  if (card.decision === "changes_requested") return "Changes requested";
  if (card.decision !== "approved") return "Answered";
  return card.approvedWithoutAcceptedReview ? "Approved without accepted review" : "Approved";
}

export function resolveProposalCardDisplay(input: ProposalCardDisplayInput) {
  const { card, isInherited } = input;
  const isPending = card.decision === "pending";
  const words = isPending ? "" : typedWords(input.typedText ?? "");
  const typed = words && `You typed: ${words}`;
  const showActions = isPending && !isInherited;
  // Permission is unknown while disconnected, so the connection is named first.
  const blockedReason = isInherited
    ? "Waiting in the original thread"
    : !input.isConnected
      ? "Reconnect to answer"
      : !input.canOperate
        ? "Only someone who can run agents on this machine can answer it."
        : null;
  const canAnswer = showActions && blockedReason === null;
  const showClose = showActions && input.serverSupportsTypedReplies;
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
        ? "T3 found no accepted cross-family review for this exact text, so plain Approve is locked."
        : null,
    /** The answer an answered card collapses to, on one line. */
    answered: isPending
      ? null
      : `${decisionLabel(input)}${typed && `. ${typed.replace(/\s+/g, " ")}`}`,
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
  const result = await input.answer?.();
  if (result?._tag === "Failure") {
    if (isAtomCommandOutcomeUnknown(result)) {
      return "Couldn't confirm before the connection dropped. Check this card once reconnected.";
    }
    const error = squashAtomCommandFailure(result);
    return thrownErrorMessage(error, input.resolve) ?? "Could not record your answer.";
  }
  const text = input.note?.trim();
  if (!text) return null;
  return input.sendNote(text).then(
    () => null,
    () => "Your note was not sent. Try again.",
  );
}

export const STALE_PROPOSAL_CARDS_COPY = {
  title: "Stale proposal cards",
  description:
    "Pending proposal cards in open threads that had a later human reply. Uncheck any card that is still live before closing.",
  loading: "Checking stale proposal cards…",
  empty: "No stale proposal cards.",
  refresh: "Refresh",
  readOnly: "Only someone who can run agents on this machine can close proposal cards.",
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

export function staleProposalCardTitles(item: StaleProposalCard) {
  return {
    cardTitle: item.cardTitle.trim() || "Untitled proposal",
    threadTitle: item.threadTitle.trim() || "Untitled thread",
  };
}

export function staleProposalCloseButtonLabel(selectedCount: number, closing: boolean): string {
  return closing ? "Closing…" : `Close selected (${selectedCount})`;
}

export function readStaleProposalCardsQuery(
  result: AsyncResult.AsyncResult<ProposalCardListStaleResult, unknown>,
  resolve?: M,
): {
  readonly items: ReadonlyArray<StaleProposalCard> | null;
  readonly loading: boolean;
  readonly error: string | null;
} {
  const items = Option.getOrNull(AsyncResult.value(result))?.items ?? null;
  const error =
    result._tag === "Failure" && !isAtomCommandInterrupted(result)
      ? (thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
        "Could not load stale proposal cards.")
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

const pluralCards = (count: number) => (count === 1 ? "proposal card" : "proposal cards");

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
  const selected = selectedStaleProposalCards(input.items, input.excludedIds);
  if (selected.length === 0) {
    return {
      closed: 0,
      alreadyClosed: 0,
      failed: 0,
      tone: "success",
      message: "No stale proposal cards selected.",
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
      firstError ??= "Couldn't confirm before the connection dropped. Refresh and check again.";
      continue;
    }
    const error = squashAtomCommandFailure(result);
    if (isAlreadyAnsweredError(error)) {
      alreadyClosed += 1;
      continue;
    }
    failed += 1;
    firstError ??=
      thrownErrorMessage(error, input.resolve) ?? "Could not close one or more proposal cards.";
  }
  if (failed === 0) {
    const message =
      alreadyClosed === 0
        ? `Closed ${closed} ${pluralCards(closed)}.`
        : closed === 0
          ? `${alreadyClosed} ${alreadyClosed === 1 ? "proposal card was" : "proposal cards were"} already closed.`
          : `Closed ${closed} ${pluralCards(closed)} (${alreadyClosed} already closed).`;
    return { closed, alreadyClosed, failed, tone: "success", message };
  }
  const resolved = closed + alreadyClosed;
  const prefix =
    resolved > 0
      ? `Closed ${resolved}, failed ${failed}.`
      : `Failed to close ${failed} ${pluralCards(failed)}.`;
  return {
    closed,
    alreadyClosed,
    failed,
    tone: "error",
    message: firstError ? `${prefix} ${firstError}` : prefix,
  };
}
