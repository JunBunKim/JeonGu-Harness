import type { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProposalCard,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import {
  readProposalReply,
  selectListeningProposalCards as selectShared,
  shouldConfirmProposalApproval,
  type ListeningProposalCardLike,
  type ProposalReplyReading,
  type ProposalReplyTurnItemRowLike,
} from "@t3tools/shared/proposalReply";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";
import type { ThreadStructure } from "./state/models.ts";
import { getUserQueuedThreadRuns } from "./state/threadWorkflows.ts";

type Card = OrchestrationV2ProposalCard;
export type ProposalReplyTurnItemRow = ProposalReplyTurnItemRowLike<Card, TurnItemId, RunId>;
export type ListeningProposalCard = ListeningProposalCardLike<Card, TurnItemId, RunId>;
export interface SelectListeningProposalCardsInput {
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<ProposalReplyTurnItemRow>;
  readonly runtimeRequests?: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "kind" | "status">>;
  readonly hasPendingSecretRequest?: boolean;
  readonly heldQueuedUserMessages: ReadonlyArray<{ readonly createdAt?: string | null }>;
}
export interface ProposalComposerBanner {
  readonly kind: "approve" | "request_changes" | "close" | "waiting" | "blocked";
  readonly listeningCards: ReadonlyArray<ListeningProposalCard>;
  readonly attachCardIds: ReadonlyArray<TurnItemId>;
  readonly reading: ProposalReplyReading;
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
  readonly canOperate?: boolean;
  readonly askedCardIds?: ReadonlySet<string>;
  readonly resolve?: M;
}
const HINTS: Readonly<Record<number, string>> = {
  2: msg('use "approve both" or the buttons'),
  3: msg('use "approve all three" or the buttons'),
};
const HINT_OTHER = msg("use the buttons");
export const selectListeningProposalCards = (input: SelectListeningProposalCardsInput) =>
  selectShared(input);
/** The cards text typed in this thread can answer. A thread waiting for a secret passes null: only its shell knows. */
export function threadListeningProposalCards(thread: ThreadStructure | null) {
  if (!thread?.visibleTurnItems.some(({ item }) => "proposalCard" in item)) return [];
  return selectListeningProposalCards({
    threadId: thread.thread.id,
    items: thread.visibleTurnItems.map(({ visibility, item }) => ({
      visibility,
      item: { ...item, startedAt: item.startedAt && DateTime.formatIso(item.startedAt) },
    })),
    runtimeRequests: thread.runtimeRequests,
    // One that is not loaded has no time, which stops every card from listening.
    heldQueuedUserMessages: getUserQueuedThreadRuns(thread)
      .map((run) => thread.messages.find(({ id }) => id === run.userMessageId))
      .filter((message) => message === undefined || message.createdBy === "user")
      .map((message) => ({ createdAt: message ? DateTime.formatIso(message.createdAt) : null })),
  });
}
const formatTitles = (names: ReadonlyArray<string>, resolve: M): string => {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) {
    return resolve(msg`${{ first: names[0]! }} and ${{ second: names[1]! }}`);
  }
  return resolve(msg`${{ items: names.slice(0, -1).join(", ") }}, and ${{ last: names.at(-1)! }}`);
};
export function deriveProposalComposerBanner(
  input: DeriveProposalComposerBannerInput,
): ProposalComposerBanner | null {
  const { listeningCards: cards, draftText: draft, askedCardIds } = input;
  const resolve = input.resolve ?? mSource;
  const count = cards.length;
  const enabled =
    input.serverSupportsTypedReplies && input.isConnected && input.canOperate !== false;
  if (!enabled || !count) return null;
  const single = count === 1 ? cards[0]! : null;
  const reading = readProposalReply(draft, count);
  const blockedCard = cards.find((c) => !c.card.gate.ok) ?? null;
  const titles = formatTitles(
    cards.map((c) => c.card.title),
    resolve,
  );
  let kind: ProposalComposerBannerKind = "waiting";
  let label = single
    ? resolve(msg`${{ title: single.card.title }} is still waiting. This message won't approve it.`)
    : resolve(msg`${{ titles }} are still waiting. This message won't approve them.`);
  let hint: string | null = null;
  if (reading.kind === "approve")
    [kind, label] = blockedCard
      ? ["blocked", resolve(msg`${{ title: blockedCard.card.title }} can't be approved now`)]
      : ["approve", resolve(msg`Sending this approves ${{ titles }}, as written.`)];
  else if (reading.kind === "request_changes" && single)
    [kind, label] = [
      "request_changes",
      resolve(msg`Sending this asks for changes to ${{ title: single.card.title }}.`),
    ];
  else if (reading.kind === "close" && single)
    [kind, label] = [
      "close",
      resolve(msg`Sending this closes ${{ title: single.card.title }} without approving it.`),
    ];
  else if (
    count >= 2 &&
    [1, 2, 3].some((n) => n !== count && readProposalReply(draft, n).kind === "approve")
  ) {
    hint = resolve(HINTS[count] ?? HINT_OTHER);
    label = resolve(
      msg`${{ titles }} are still waiting. This message won't approve them: ${{ hint }}.`,
    );
  }
  const canSingle = kind === "waiting" && single !== null && single.card.gate.ok;
  const askFirst =
    canSingle && shouldConfirmProposalApproval(draft, 1) && !askedCardIds?.has(single.turnItemId);
  return {
    kind,
    listeningCards: cards,
    attachCardIds: cards.map((c) => c.turnItemId),
    reading,
    blockedCard,
    blockedReason: blockedCard ? blockedCard.card.gate.line || blockedCard.card.gate.code : null,
    blocksSend: kind === "blocked",
    showApproveAndSend: canSingle,
    askFirst,
    askFirstQuestion:
      askFirst && single ? resolve(msg`Does this approve ${{ title: single.card.title }}?`) : null,
    label,
    hint,
  };
}
