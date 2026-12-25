import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProposalCard } from "@t3tools/contracts/orchestrationV2";
import { isOrchestrationV2TurnItemVisible } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveProposalComposerBanner,
  selectListeningProposalCards,
  threadListeningProposalCards,
  type ListeningProposalCard,
  type ProposalComposerBanner,
  type ProposalReplyTurnItemRow,
} from "./proposalReplyState.ts";
import { v2MessageRow, v2Now, v2Projection } from "./state/orchestrationV2TestFixtures.ts";

const [T1, T2] = [ThreadId.make("t1"), ThreadId.make("t2")];
const [R1, R2] = [RunId.make("r1"), RunId.make("r2")];
const GATE = { families: [], reviewThreadIds: [], checkedAt: "2026-12-24T00:00:00Z" };
const card = (id: string, title: string, ok = true, decision = "pending") =>
  ({
    cardId: `card:${id}`,
    title,
    draftPath: ".plans/a.md",
    sha256: "a".repeat(64),
    body: "b",
    decision,
    gate: { ...GATE, code: ok ? "READY" : "REVIEW_RUNNING", ok, line: ok ? "READY" : "Running." },
  }) satisfies OrchestrationV2ProposalCard;
const item = (id: string, title: string, ok = true): ListeningProposalCard => ({
  turnItemId: TurnItemId.make(`turn-item:${id}`),
  runId: R1,
  card: card(id, title, ok),
});
type RowOpt = { r?: RunId; d?: string; v?: "local" | "inherited"; t?: ThreadId; at?: string };
type RunOpt = { s?: boolean; c?: boolean; op?: boolean; a?: ReadonlySet<string> };
type Kind = ProposalComposerBanner["kind"];
type Want = Partial<ProposalComposerBanner>;

describe("proposalReplyState", () => {
  it("reads a thread's waiting card unless a queued message is newer or not loaded", () => {
    const row = v2MessageRow("c", 1);
    const notice = { type: "system_notice", runId: R1, proposalCard: card("c", "c") };
    const listening = (hours: number, id = "m") =>
      threadListeningProposalCards({
        ...v2Projection,
        runs: [{ status: "queued", userMessageId: "m" }],
        messages: [{ id, createdBy: "user", createdAt: DateTime.add(v2Now, { hours }) }],
        visibleTurnItems: [{ ...row, item: { ...row.item, ...notice } }],
      } as unknown as typeof v2Projection).length;
    expect([listening(-1), listening(1), listening(-1, "other")]).toEqual([1, 0, 0]);
  });
  it("selects pending local cards in the latest turn without replies, queued replies, or questions", () => {
    const row = (id: string, type: string, o?: RowOpt): ProposalReplyTurnItemRow => ({
      visibility: o?.v ?? "local",
      item: {
        id: TurnItemId.make(`turn-item:${id}`),
        threadId: o?.t ?? T1,
        runId: o?.r ?? R1,
        type,
        ...(o?.at ? { startedAt: o.at } : {}),
        ...(type === "system_notice" ? { proposalCard: card(id, id, true, o?.d) } : {}),
      },
    });
    const c = (id: string, o?: RowOpt) => row(id, "system_notice", o);
    const u = (id: string, r?: RunId) => row(id, "user_message", r ? { r } : undefined);
    const a = (id: string, r?: RunId) => row(id, "assistant_message", r ? { r } : undefined);
    const base = { threadId: T1, heldQueuedUserMessages: [] };
    const pick = (items: ReadonlyArray<ProposalReplyTurnItemRow>, extra = {}) =>
      selectListeningProposalCards({ ...base, items, ...extra }).map((x) => x.turnItemId);
    const latest = [u("u1"), c("old"), u("u2", R2), c("new", { r: R2 }), a("a2", R2)];
    expect(pick(latest)).toEqual(["turn-item:new"]);
    const skip = [c("i", { v: "inherited" }), c("o", { t: T2 }), c("d", { d: "approved" })];
    for (const p of [skip, [c("c1"), u("u")], [c("c1"), a("a2", R2)]]) expect(pick(p)).toEqual([]);
    const rq = (kind: string) => ({ runtimeRequests: [{ kind, status: "pending" }] });
    expect([pick([c("c1")], rq("user_input")), pick([c("c1")], rq("dynamic_tool_call"))]).toEqual([
      [],
      ["turn-item:c1"],
    ]);
    const q = {
      type: "user_message",
      runId: R2,
      nodeId: null,
      inputIntent: "queued_turn",
    } as const;
    const runs = [{ id: R2, status: "queued" as const }];
    const show = isOrchestrationV2TurnItemVisible({ item: q, runs, attempts: [], items: [q] });
    expect(show).toBe(false);
    const vis = [c("c1", { at: "2026-12-24T00:00:03Z" })];
    const [t5, t1] = ["2026-12-24T00:00:05Z", "2026-12-24T00:00:01Z"];
    const h = (at?: string) => ({ heldQueuedUserMessages: [at ? { createdAt: at } : {}] });
    for (const x of [h(t5), h(), { hasPendingSecretRequest: true }])
      expect(pick(vis, x)).toEqual([]);
    expect([pick([c("c1")], h(t5)), pick(vis, h(t1))]).toEqual([[], ["turn-item:c1"]]);
  });
  it("derives banner visibility, offline/permission hiding, blocks, ask-first, and hints", () => {
    const [c1, c2, c3] = [item("c1", "A"), item("c2", "B"), item("c3", "C")];
    const [lk, id1, id2] = [item("lk", "L", false), c1.turnItemId, c2.turnItemId];
    const run = (cards: ReadonlyArray<ListeningProposalCard>, draftText: string, o?: RunOpt) =>
      deriveProposalComposerBanner({
        listeningCards: cards,
        draftText,
        serverSupportsTypedReplies: o?.s ?? true,
        isConnected: o?.c ?? true,
        ...(o?.op !== undefined ? { canOperate: o.op } : {}),
        ...(o?.a ? { askedCardIds: o.a } : {}),
      });
    const chk = (cs: ListeningProposalCard[], d: string, kind: Kind, t: string, w: Want = {}) => {
      const got = run(cs, d)!;
      expect(got, d).toMatchObject({ kind, ...w });
      expect(got.label, d).toContain(t);
    };
    for (const o of [{ s: false }, { c: false }, { op: false }])
      expect(run([c1], "approved", o)).toBeNull();
    expect(run([], "approved")).toBeNull();
    chk([c1], "approved", "approve", "A", { blocksSend: false, attachCardIds: [id1] });
    chk([c1, c2], "approve both", "approve", "B", { attachCardIds: [id1, id2], hint: null });
    chk([c1, lk], "approve both", "blocked", "L", { blocksSend: true, blockedReason: "Running." });
    chk([lk], "approve restart", "waiting", "L", { showApproveAndSend: false, askFirst: false });
    chk([c1], "approve restart", "waiting", "A", { showApproveAndSend: true, askFirst: true });
    chk([c1], "request changes: G15", "request_changes", "A", { blocksSend: false });
    chk([c1], "park it", "close", "A", { blocksSend: false });
    chk([c1, c2], "approved", "waiting", "A", { hint: 'use "approve both" or the buttons' });
    const h3 = 'use "approve all three" or the buttons';
    chk([c1, c2, c3], "approved", "waiting", "C", { hint: h3 });
    expect(run([c1], "approve restart")?.askFirstQuestion).toContain("A");
    expect(run([c1], "approve restart", { a: new Set([id1]) })?.askFirst).toBe(false);
  });
});
