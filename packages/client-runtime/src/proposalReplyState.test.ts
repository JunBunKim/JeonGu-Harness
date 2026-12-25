import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProposalCard } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveProposalComposerBanner,
  selectListeningProposalCards,
  type ListeningProposalCard,
  type ProposalComposerBanner,
  type ProposalReplyTurnItemRow,
} from "./proposalReplyState.ts";

const [T1, T2] = [ThreadId.make("t1"), ThreadId.make("t2")];
const [R1, R2] = [RunId.make("r1"), RunId.make("r2")];
const GATE = { families: [], reviewThreadIds: [], checkedAt: "2026-12-24T00:00:00Z" };
const card = (id: string, title: string, ok = true, decision = "pending") =>
  ({
    cardId: id,
    title,
    draftPath: ".plans/a.md",
    sha256: "a".repeat(64),
    body: "b",
    decision,
    gate: { ...GATE, code: ok ? "READY" : "REVIEW_RUNNING", ok, line: ok ? "READY" : "Running." },
  }) satisfies OrchestrationV2ProposalCard;
const item = (id: string, title: string, ok = true): ListeningProposalCard => ({
  turnItemId: TurnItemId.make(id),
  runId: R1,
  card: card(id, title, ok),
});
const sig = (b: ProposalComposerBanner | null) =>
  b && `${b.kind}|${+b.blocksSend}${+b.showApproveAndSend}${+b.askFirst}|${b.label}`;
type RowOpt = { r?: RunId; d?: string; v?: "local" | "inherited"; t?: ThreadId };
type RunOpt = { s?: boolean; c?: boolean; a?: ReadonlySet<string> };

describe("proposalReplyState", () => {
  it("selects pending local cards in the latest turn without a later reply or open question", () => {
    const pick = (items: ReadonlyArray<ProposalReplyTurnItemRow>, extra = {}) =>
      selectListeningProposalCards({ threadId: T1, items, ...extra }).map((x) => x.turnItemId);
    const row = (id: string, type: string, o?: RowOpt): ProposalReplyTurnItemRow => ({
      visibility: o?.v ?? "local",
      item: {
        id: TurnItemId.make(id),
        threadId: o?.t ?? T1,
        runId: o?.r ?? R1,
        type,
        ...(type === "system_notice" ? { proposalCard: card(id, id, true, o?.d) } : {}),
      },
    });
    const c = (id: string, o?: RowOpt) => row(id, "system_notice", o);
    const u = (id: string, r?: RunId) => row(id, "user_message", r ? { r } : undefined);
    const a = (id: string, r?: RunId) => row(id, "assistant_message", r ? { r } : undefined);
    expect(pick([u("u1"), c("old"), u("u2", R2), c("new", { r: R2 }), a("a2", R2)])).toEqual([
      "new",
    ]);
    expect(
      pick([c("i", { v: "inherited" }), c("o", { t: T2 }), c("d", { d: "approved" })]),
    ).toEqual([]);
    expect([pick([c("c1"), u("u")]), pick([c("c1"), a("a2", R2)])]).toEqual([[], []]);
    expect(pick([c("c1")], { hasOpenAgentQuestion: true })).toEqual([]);
    const req = (kind: "user_input" | "dynamic_tool_call") => ({
      runtimeRequests: [{ kind, status: "pending" as const }],
    });
    expect([pick([c("c1")], req("user_input")), pick([c("c1")], req("dynamic_tool_call"))]).toEqual(
      [[], ["c1"]],
    );
  });
  it("derives banner visibility, offline IDs, labels, blocks, ask-first, and hints", () => {
    const [c1, c2, c3, lk] = [
      item("c1", "A"),
      item("c2", "B"),
      item("c3", "C"),
      item("lk", "L", false),
    ];
    const run = (cards: ReadonlyArray<ListeningProposalCard>, draftText: string, o?: RunOpt) =>
      deriveProposalComposerBanner({
        listeningCards: cards,
        draftText,
        serverSupportsTypedReplies: o?.s ?? true,
        isConnected: o?.c ?? true,
        ...(o?.a ? { askedCardIds: o.a } : {}),
      });
    expect([run([c1], "approved", { s: false }), run([], "approved")]).toEqual([null, null]);
    const off = run([c1], "approve restart", { c: false })!;
    expect([off.attachCardIds, off.askFirst, off.showApproveAndSend]).toEqual([[], false, false]);
    const chk = (cards: ReadonlyArray<ListeningProposalCard>, draft: string, want: string) =>
      expect(sig(run(cards, draft)), draft).toBe(want);
    chk([c1], "approved", "approve|000|Sending this approves A, as written.");
    chk([c1, c2], "approve both", "approve|000|Sending this approves A and B, as written.");
    chk([lk], "approved", "blocked|100|L can't be approved now");
    chk([c1, lk], "approve both", "blocked|100|L can't be approved now");
    chk([lk], "approve restart", "waiting|000|L is still waiting. This message won't approve it.");
    chk([c1], "approve restart", "waiting|011|A is still waiting. This message won't approve it.");
    chk([c1], "request changes: G15", "request_changes|000|Sending this asks for changes to A.");
    chk([c1], "park it", "close|000|Sending this closes A without approving it.");
    expect(run([c1], "approved")?.attachCardIds).toEqual(["c1"]);
    expect(run([lk], "approved")?.blockedReason).toBe("Running.");
    expect(run([c1], "approve restart")?.askFirstQuestion).toBe("Does this approve A?");
    expect(run([c1], "approve restart", { a: new Set(["c1"]) })?.askFirst).toBe(false);
    expect(run([c1, c2], "approved")?.hint).toBe('use "approve both" or the buttons');
    expect(run([c1, c2, c3], "approved")?.hint).toBe('use "approve all three" or the buttons');
  });
});
