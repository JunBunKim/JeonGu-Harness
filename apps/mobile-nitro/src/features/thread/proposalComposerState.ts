import * as PR from "@t3tools/client-runtime/proposal-reply-state";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as RT from "@t3tools/client-runtime/state/runtime";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

export type SendMode = "send" | "approve_and_send";
export type ReplyPayload = { cardIds: readonly TurnItemId[]; approveCardId?: TurnItemId };
export type UnconfirmedNotice = { key: string; ids: readonly TurnItemId[]; msg: string };
export type ComposerInput = PR.DeriveProposalComposerBannerInput & {
  editingQueuedMessage?: boolean;
  isLocalCommand?: boolean;
};
export const CANNOT_APPROVE = msg("This proposal can't be approved right now.");
export const ASK_FIRST_ACTIONS = [
  { title: msg("Keep editing"), style: "cancel", choice: "keep_editing" },
  { title: msg("Just send"), style: "default", choice: "just_send" },
  { title: msg("Approve and send"), style: "default", choice: "approve_and_send" },
] as const;
export const askFirstActions = (resolve: M = mSource) =>
  ASK_FIRST_ACTIONS.map((action) => ({ ...action, title: resolve(action.title) }));
export const askFirstChoice = (i: number) => ASK_FIRST_ACTIONS[i]?.choice ?? "keep_editing";
const UNCONFIRMED = msg(
  "Could not confirm whether this was recorded. Your text was kept here; reconnect to check the proposal's status.",
);
const iso = (d: DateTime.Utc | null | undefined) => (d ? DateTime.formatIso(d) : null);
export function selectListeningCards(p: ThreadStructure | null | undefined) {
  if (!p) return [];
  let sec = false;
  const items = p.visibleTurnItems.map(({ item: it, visibility }) => {
    const local = visibility !== "inherited" && it.threadId === p.thread.id;
    if (local && it.type === "secret_request" && it.secretStatus === "pending") sec = true;
    return { visibility, item: { ...it, startedAt: iso(it.startedAt) } };
  });
  const q = getUserQueuedThreadRuns(p);
  const byId = q.length ? new Map(p.messages.map((m) => [m.id, m])) : null;
  const held = q.flatMap((r) => {
    const m = byId?.get(r.userMessageId);
    return m && m.createdBy !== "user" ? [] : [{ createdAt: iso(m?.createdAt) }];
  });
  return PR.selectListeningProposalCards({
    threadId: p.thread.id,
    items,
    runtimeRequests: p.runtimeRequests,
    hasPendingSecretRequest: sec,
    heldQueuedUserMessages: held,
  });
}
export const selectPendingCardIds = (p: ThreadStructure | null) =>
  p
    ? p.visibleTurnItems.flatMap(({ item: it }) =>
        it.type === "system_notice" && it.proposalCard?.decision === "pending" ? [it.id] : [],
      )
    : null;
export const deriveBanner = (i: ComposerInput) =>
  i.editingQueuedMessage || i.isLocalCommand || !i.draftText.trim()
    ? null
    : PR.deriveProposalComposerBanner(i);
export function planProposalSend(i: ComposerInput & { mode: SendMode; skipAsk?: boolean }) {
  const resolve = i.resolve ?? mSource;
  const b = deriveBanner(i);
  const block = (message: string) => ({ kind: "block" as const, message });
  const send = (r: ReplyPayload | undefined, waitForSession: boolean) => ({
    kind: "dispatch" as const,
    options: { ...(r ? { proposalReply: r } : {}), waitForSession },
  });
  if (i.mode === "approve_and_send") {
    if (!i.isConnected) return block(resolve(msg("Reconnect to approve and send.")));
    const s = b?.showApproveAndSend && b.listeningCards.length === 1 ? b.listeningCards[0] : null;
    return s
      ? send({ cardIds: b!.attachCardIds, approveCardId: s.turnItemId }, false)
      : block(b?.blockedReason ?? resolve(CANNOT_APPROVE));
  }
  if (b?.blocksSend) return block(b.blockedReason ?? b.label);
  if (!i.skipAsk && b?.askFirst && b.listeningCards.length === 1) {
    const cardId = b.listeningCards[0]!.turnItemId;
    return { kind: "ask_first" as const, cardId, question: b.askFirstQuestion! };
  }
  return send(b ? { cardIds: b.attachCardIds } : undefined, true);
}
export type SendDispatch = Extract<ReturnType<typeof planProposalSend>, { kind: "dispatch" }>;
export function resolveSendOutcome<A, E>(
  r: RT.AtomCommandResult<A, E> | null,
  reply: ReplyPayload | undefined,
  fmt: (r: Extract<RT.AtomCommandResult<A, E>, { _tag: "Failure" }>) => string,
  resolve: M = mSource,
) {
  if (!r)
    return { kind: "failed" as const, message: resolve(msg("This thread is still loading.")) };
  if (r._tag === "Success") return { kind: "sent" as const };
  if (reply && RT.isAtomCommandOutcomeUnknown(r))
    return { kind: "unconfirmed" as const, cardIds: reply.cardIds, message: resolve(UNCONFIRMED) };
  return { kind: "failed" as const, message: fmt(r) };
}
export const hasPendingCards = (ids: readonly TurnItemId[] | null, target: readonly TurnItemId[]) =>
  ids === null || target.some((id) => ids.includes(id));
export const isQueuedRunEditable = (ctx?: { guest?: unknown; proposalAnswer?: boolean }) =>
  ctx?.guest === undefined && ctx?.proposalAnswer !== true;
