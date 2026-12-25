import { CommandId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProposalCard } from "@t3tools/contracts/orchestrationV2";
import {
  ProposalCardAnswerError,
  type ProposalCardAnswerInput,
  type StaleProposalCard,
} from "@t3tools/contracts/proposalCard";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import {
  closeStaleProposalCards,
  proposalGateStatus,
  readStaleProposalCardsQuery,
  resolveProposalCardDisplay,
  selectedStaleProposalCards,
  staleProposalCardTitles,
  staleProposalCloseButtonLabel,
  submitProposalAnswer,
  supportsStaleProposalCards,
  toggleStaleProposalCardExclusion,
} from "./proposalCard.ts";

type Gate = OrchestrationV2ProposalCard["gate"];

const gate = (overrides: Partial<Gate> = {}): Gate => ({
  code: "READY",
  ok: true,
  line: "READY",
  families: ["codex"],
  reviewThreadIds: [],
  checkedAt: "2026-12-24T00:00:00.000Z",
  ...overrides,
});
const running = gate({ code: "REVIEW_RUNNING", ok: false, line: "BLOCKED: review running" });
const draft = { cardId: "1", title: "Title", draftPath: "draft.md", sha256: "abc", body: "" };

const display = (
  card: Partial<OrchestrationV2ProposalCard> = {},
  input: Partial<Parameters<typeof resolveProposalCardDisplay>[0]> = {},
) =>
  resolveProposalCardDisplay({
    card: { ...draft, gate: gate(), decision: "pending", ...card },
    isInherited: false,
    serverSupportsTypedReplies: true,
    isConnected: true,
    canOperate: true,
    formatTime: () => "14:05",
    ...input,
  });

const allOff = { canApprove: false, canRequestChanges: false, canClose: false };
const open = { canRequestChanges: true, canClose: true, disabledReason: null };
const fresh = { reviewMode: "fresh-context" } as const;

// ProposalReview.browser.test.tsx covers the other badges and "Where it works" on the web card.
it.each<[Partial<Gate>, string, string]>([
  [{ families: ["codex", "gemini"] }, "Reviewed & accepted by Codex, Gemini", "success"],
  [{ ...fresh, code: "SPLIT" }, "Disputed (2 rounds · fresh-context, same family)", "warning"],
  [{ code: "DB_UNAVAILABLE" }, "Unreviewed: review database unavailable", "error"],
  [{ code: "FROM_A_NEWER_SERVER" }, "Unreviewed", "outline"],
])("badges %o as %s", (status, label, tone) => {
  expect(proposalGateStatus(gate(status))).toEqual({ label, tone });
});

it("offers every action on a reviewed card, and locks only Approve without a review", () => {
  expect(display()).toMatchObject({ ...open, canApprove: true, approveLockReason: null });
  expect(display({ gate: running })).toMatchObject({
    ...open,
    canApprove: false,
    approveLockReason: expect.stringMatching(/^T3 found no accepted cross-family review/),
    shouldPollRefresh: true,
  });
});

it.each([
  [{ isConnected: false, canOperate: false }, "Reconnect to answer", true],
  [{ canOperate: false }, "Only someone who can run agents on this machine can answer it.", true],
  [{ isInherited: true }, "Waiting in the original thread", false],
])("turns every action off for %o", (input, disabledReason, showActions) => {
  expect(display({ gate: running }, input)).toMatchObject({
    ...allOff,
    showActions,
    showClose: showActions,
    disabledReason,
    approveLockReason: null,
    shouldPollRefresh: false,
  });
});

it.each([
  [{ decision: "approved" }, "Approved"],
  [{ decision: "closed", decidedAt: "2026-12-24T22:05:00Z" }, "Closed · 14:05"],
  [{ decision: "closed" }, "Closed"],
  [{ decision: "changes_requested" }, "Changes requested"],
  [{ decision: "from_a_newer_server" }, "Answered"],
])("collapses an answered card: %o", (card, answered) => {
  expect(display({ gate: running, ...card })).toMatchObject({
    ...allOff,
    showClose: false,
    disabledReason: null,
    approveLockReason: null,
    answered,
    shouldPollRefresh: false,
  });
});

it("sends a note only once its answer is saved, and never calls a lost reply a refusal", async () => {
  const sent: Array<string> = [];
  const press = (result: AsyncResult.AsyncResult<void, ProposalCardAnswerError> | null) =>
    submitProposalAnswer({
      answer: result && (async () => result as AsyncResult.Success<void>),
      note: " Fix it ",
      sendNote: async (text) => sent.push(text),
    });
  const refused = new ProposalCardAnswerError({ reason: "already_answered" });
  expect(await press(AsyncResult.fail(refused))).toBe("This proposal was already answered.");
  expect(await press(AsyncResult.failure(Cause.interrupt()))).toMatch(/^Couldn't confirm/);
  expect(sent).toEqual([]);
  expect(await press(AsyncResult.success(undefined))).toBeNull();
  expect(await press(null)).toBeNull();
  expect(sent).toEqual(["Fix it", "Fix it"]);
});

const staleItem = (
  id: string,
  cardTitle = `Card ${id}`,
  threadTitle = `Thread ${id}`,
): StaleProposalCard => ({
  threadId: ThreadId.make(`t-${id}`),
  threadTitle,
  turnItemId: TurnItemId.make(`item-${id}`),
  cardTitle,
  startedAt: "2026-12-24T00:00:00.000Z",
});

it("gates stale proposal cards on both server capabilities and keeps exclusions clean", () => {
  expect(supportsStaleProposalCards({ proposalStaleList: true, proposalTypedReplies: true })).toBe(
    true,
  );
  expect(supportsStaleProposalCards({ proposalStaleList: true })).toBe(false);
  expect(supportsStaleProposalCards({ proposalTypedReplies: true })).toBe(false);
  expect(supportsStaleProposalCards(null)).toBe(false);

  const items = [staleItem("1"), staleItem("2")];
  const excluded = toggleStaleProposalCardExclusion(new Set(), items[0]!.turnItemId);
  expect(selectedStaleProposalCards(items, excluded).map((i) => i.turnItemId)).toEqual([
    items[1]!.turnItemId,
  ]);
  expect(toggleStaleProposalCardExclusion(excluded, items[0]!.turnItemId).size).toBe(0);
  expect(staleProposalCloseButtonLabel(2, false)).toBe("Close selected (2)");
  expect(staleProposalCloseButtonLabel(2, true)).toBe("Closing…");
  expect(staleProposalCardTitles(staleItem("3", "  ", ""))).toEqual({
    cardTitle: "Untitled proposal",
    threadTitle: "Untitled thread",
  });
  expect(readStaleProposalCardsQuery(AsyncResult.initial(false))).toEqual({
    items: null,
    loading: true,
    error: null,
  });
  expect(readStaleProposalCardsQuery(AsyncResult.success({ items }))).toEqual({
    items,
    loading: false,
    error: null,
  });
  expect(readStaleProposalCardsQuery(AsyncResult.fail(new Error("boom")))).toEqual({
    items: null,
    loading: false,
    error: "boom",
  });
});

it("closes only checked stale cards with fresh commandIds, treats already_answered as closed, and reports failures", async () => {
  const items = [staleItem("1"), staleItem("2"), staleItem("3")];
  const excluded = new Set([items[1]!.turnItemId]);
  const calls: Array<ProposalCardAnswerInput & { readonly commandId: CommandId }> = [];
  let seq = 0;

  const ok = await closeStaleProposalCards({
    items,
    excludedIds: excluded,
    createCommandId: () => CommandId.make(`cmd-${++seq}`),
    closeCard: async (req) => {
      calls.push(req);
      return req.turnItemId === items[2]!.turnItemId
        ? AsyncResult.fail(new ProposalCardAnswerError({ reason: "already_answered" }))
        : AsyncResult.success(undefined);
    },
  });
  expect(calls).toEqual([
    {
      threadId: items[0]!.threadId,
      turnItemId: items[0]!.turnItemId,
      answer: "close",
      commandId: "cmd-1",
    },
    {
      threadId: items[2]!.threadId,
      turnItemId: items[2]!.turnItemId,
      answer: "close",
      commandId: "cmd-2",
    },
  ]);
  expect(ok).toEqual({
    closed: 1,
    alreadyClosed: 1,
    failed: 0,
    tone: "success",
    message: "Closed 1 proposal card (1 already closed).",
  });

  const partial = await closeStaleProposalCards({
    items: [items[0]!, items[2]!],
    excludedIds: new Set(),
    createCommandId: () => CommandId.make(`cmd-${++seq}`),
    closeCard: async (req) =>
      req.turnItemId === items[0]!.turnItemId
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.interrupt()),
  });
  expect(partial).toMatchObject({ closed: 1, alreadyClosed: 0, failed: 1, tone: "error" });
  expect(partial.message).toMatch(/^Closed 1, failed 1\. Couldn't confirm/);
});
