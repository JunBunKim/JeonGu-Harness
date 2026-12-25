import type { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProposalCard,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import {
  readProposalReply,
  shouldConfirmProposalApproval,
  type ProposalReplyReading,
} from "@t3tools/shared/proposalReply";

export interface ProposalReplyTurnItemRow {
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: {
    readonly id: TurnItemId;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly type: string;
    readonly proposalCard?: OrchestrationV2ProposalCard | undefined;
  };
}
export interface ListeningProposalCard {
  readonly turnItemId: TurnItemId;
  readonly runId: RunId;
  readonly card: OrchestrationV2ProposalCard;
}
export interface SelectListeningProposalCardsInput {
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<ProposalReplyTurnItemRow>;
  readonly hasOpenAgentQuestion?: boolean;
  readonly runtimeRequests?: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "kind" | "status">>;
}
export interface ProposalComposerBanner {
  readonly kind: "approve" | "request_changes" | "close" | "waiting" | "blocked";
  readonly listeningCards: ReadonlyArray<ListeningProposalCard>;
  readonly attachCardIds: ReadonlyArray<TurnItemId>;
  readonly reading: ProposalReplyReading;
  readonly canApproveAll: boolean;
  readonly blockedCard: ListeningProposalCard | null;
  readonly blockedReason: string | null;
  readonly blocksSend: boolean;
  readonly showApproveAndSend: boolean;
  readonly askFirst: boolean;
  readonly askFirstQuestion: string | null;
  readonly label: string;
  readonly hint: string | null;
}
export type ProposalComposerBannerKind = ProposalComposerBanner["kind"];
export interface DeriveProposalComposerBannerInput {
  readonly listeningCards: ReadonlyArray<ListeningProposalCard>;
  readonly draftText: string;
  readonly serverSupportsTypedReplies: boolean;
  readonly isConnected: boolean;
  readonly askedCardIds?: ReadonlySet<string>;
}

const MULTI_HINTS: Readonly<Record<number, string>> = {
  2: 'use "approve both" or the buttons',
  3: 'use "approve all three" or the buttons',
};
export function selectListeningProposalCards(
  input: SelectListeningProposalCardsInput,
): ReadonlyArray<ListeningProposalCard> {
  if (
    input.hasOpenAgentQuestion ||
    input.runtimeRequests?.some((r) => r.status === "pending" && r.kind !== "dynamic_tool_call")
  )
    return [];
  let latestRunId: RunId | null = null;
  let lastUser = -1;
  for (let i = 0; i < input.items.length; i += 1) {
    const { visibility, item } = input.items[i]!;
    if (visibility === "inherited" || item.threadId !== input.threadId) continue;
    if (item.runId !== null) latestRunId = item.runId;
    if (item.type === "user_message") lastUser = i;
  }
  if (latestRunId === null) return [];
  const out: ListeningProposalCard[] = [];
  for (const { visibility, item } of input.items.slice(lastUser + 1)) {
    const card = item.type === "system_notice" ? item.proposalCard : undefined;
    if (
      visibility === "inherited" ||
      item.threadId !== input.threadId ||
      item.runId !== latestRunId
    )
      continue;
    if (card?.decision === "pending") out.push({ turnItemId: item.id, runId: latestRunId, card });
  }
  return out;
}
export function deriveProposalComposerBanner(
  input: DeriveProposalComposerBannerInput,
): ProposalComposerBanner | null {
  if (!input.serverSupportsTypedReplies || input.listeningCards.length === 0) return null;
  const { listeningCards, draftText, isConnected, askedCardIds } = input;
  const count = listeningCards.length;
  const single = count === 1 ? listeningCards[0]! : null;
  const reading = readProposalReply(draftText, count);
  const blockedCard = listeningCards.find((c) => !c.card.gate.ok) ?? null;
  const names = listeningCards.map((c) => c.card.title);
  const titles =
    names.length <= 2
      ? names.join(" and ")
      : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
  let kind: ProposalComposerBannerKind = "waiting";
  let label = single
    ? `${single.card.title} is still waiting. This message won't approve it.`
    : `${titles} are still waiting. This message won't approve them.`;
  let hint: string | null = null;
  if (reading.kind === "approve") {
    kind = blockedCard ? "blocked" : "approve";
    label = blockedCard
      ? `${blockedCard.card.title} can't be approved now`
      : `Sending this approves ${titles}, as written.`;
  } else if (reading.kind === "request_changes" && single) {
    kind = "request_changes";
    label = `Sending this asks for changes to ${single.card.title}.`;
  } else if (reading.kind === "close" && single) {
    kind = "close";
    label = `Sending this closes ${single.card.title} without approving it.`;
  } else if (
    count >= 2 &&
    [1, 2, 3].some((n) => n !== count && readProposalReply(draftText, n).kind === "approve")
  ) {
    hint = MULTI_HINTS[count] ?? "use the buttons";
    label = `${label.slice(0, -1)}: ${hint}.`;
  }
  const canSingle = kind === "waiting" && isConnected && single !== null && single.card.gate.ok;
  const askFirst =
    canSingle &&
    shouldConfirmProposalApproval(draftText, 1) &&
    !askedCardIds?.has(single.turnItemId);
  return {
    kind,
    listeningCards,
    attachCardIds: isConnected ? listeningCards.map((c) => c.turnItemId) : [],
    reading,
    canApproveAll: blockedCard === null,
    blockedCard,
    blockedReason: blockedCard ? blockedCard.card.gate.line || blockedCard.card.gate.code : null,
    blocksSend: kind === "blocked",
    showApproveAndSend: canSingle,
    askFirst,
    askFirstQuestion: askFirst && single ? `Does this approve ${single.card.title}?` : null,
    label,
    hint,
  };
}
