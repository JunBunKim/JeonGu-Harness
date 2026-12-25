import { EnvironmentRpcUnavailableError as RpcErr } from "@t3tools/client-runtime/rpc";
import { atomCommandFailureMessage as fmtErr } from "@t3tools/client-runtime/state/runtime";
import { createEnvironmentThreadDetailAtoms } from "@t3tools/client-runtime/state/threads";
import * as B from "@t3tools/contracts/baseSchemas";
import * as V2 from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import * as P from "./proposalComposerState.ts";

const [E1, T1, T] = [B.EnvironmentId.make("e1"), B.ThreadId.make("t1"), B.TurnItemId.make];
const [R1, R2, C1] = [B.RunId.make("r1"), B.RunId.make("r2"), T("c1")];
const [M1, M2] = [B.MessageId.make("m1"), B.MessageId.make("m2")];
const APP = { cardIds: [C1], approveCardId: C1 };
const EMPTY = { thread: { id: T1 }, turnItems: [], runtimeRequests: [], runs: [], messages: [] };
const G = { families: [], reviewThreadIds: [], checkedAt: "2026-12-24T00:00:00Z" };
const iso = (s: string) => DateTime.makeUnsafe(s);
const card = (ok = true, decision = "pending"): V2.OrchestrationV2ProposalCard => ({
  cardId: "c:1",
  title: "Plan A",
  draftPath: ".plans/a.md",
  sha256: "a".repeat(64),
  body: "b",
  decision,
  gate: { ...G, code: ok ? "READY" : "REVIEW_RUNNING", ok, line: ok ? "READY" : "Review running." },
});
type Opt = { d?: string; ok?: boolean; sec?: boolean; req?: boolean; qAt?: string | null };
const row = (id: B.TurnItemId, type: string, x: Record<string, unknown> = {}) => ({
  visibility: "local" as const,
  item: { id, threadId: T1, runId: R1, type, startedAt: iso("2026-12-24T00:00:03Z"), ...x },
});
const proj = (o?: Opt): Parameters<typeof P.selectListeningCards>[0] => {
  const vis = [row(C1, "system_notice", { proposalCard: card(o?.ok, o?.d) })];
  if (o?.sec) vis.push(row(T("s"), "secret_request", { secretStatus: "pending" }));
  const messages = [{ id: M1, createdBy: "user", createdAt: iso("2026-12-24T00:00:01Z") }];
  if (o?.qAt) messages.push({ id: M2, createdBy: "user", createdAt: iso(o.qAt) });
  const runtimeRequests = o?.req ? [{ kind: "user_input", status: "pending" }] : [];
  const runs = o?.qAt !== undefined ? [{ id: R2, status: "queued", userMessageId: M2 }] : [];
  return { ...EMPTY, visibleTurnItems: vis, runtimeRequests, runs, messages } as never;
};
const BASE: P.ComposerInput = {
  listeningCards: [{ turnItemId: C1, runId: R1, card: card() }],
  draftText: "sounds good, run step 2",
  serverSupportsTypedReplies: true,
  isConnected: true,
  canOperate: true,
};
const plan = (mode: P.SendMode, o: Partial<P.ComposerInput> = {}) =>
  P.planProposalSend({ ...BASE, ...o, mode });
const fail = (e: unknown) => AsyncResult.failure(Cause.fail(e));

describe("proposalComposerState", () => {
  it("selects listening cards and stays quiet across 20 tool updates via structureValueAtom", () => {
    const sel = (o?: Opt) => P.selectListeningCards(proj(o));
    expect(sel().map((c) => c.turnItemId)).toEqual([C1]);
    expect(sel({ qAt: "2026-12-24T00:00:01Z" })).toHaveLength(1);
    for (const o of [{ sec: true }, { req: true }, { qAt: "2026-12-24T00:00:05Z" }, { qAt: null }])
      expect(sel(o)).toEqual([]);
    const wrap = (vis: ReturnType<typeof row>[]) =>
      AsyncResult.success({ data: Option.some({ ...EMPTY, visibleTurnItems: vis }) });
    const items = [row(T("u0"), "user_message")];
    const [st, ref] = [Atom.make(wrap(items)), { environmentId: E1, threadId: T1 }];
    const [det, reg] = [createEnvironmentThreadDetailAtoms(() => st as never), AtomRegistry.make()];
    let [lc, pc] = [0, 0];
    reg.subscribe(det.structureValueAtom(ref, P.selectListeningCards), () => lc++);
    reg.subscribe(det.structureValueAtom(ref, P.selectPendingCardIds), () => pc++);
    for (let i = 0; i < 20; i++) {
      items.push(row(T(`tool-${i}`), "command_execution", { status: "running" }));
      reg.set(st, wrap([...items]));
    }
    expect([lc, pc]).toEqual([0, 0]);
    reg.set(st, wrap([...items, row(C1, "system_notice", { proposalCard: card() })]));
    expect([lc, pc]).toEqual([1, 1]);
    reg.dispose();
  });
  it("gates Approve and send, blocksSend, and ask-first 3-way actions", () => {
    for (const o of [{ editingQueuedMessage: true }, { draftText: " " }, { isLocalCommand: true }])
      expect(P.deriveBanner({ ...BASE, ...o })).toBeNull();
    for (const k of ["isConnected", "canOperate", "serverSupportsTypedReplies"] as const) {
      const o = { [k]: false };
      expect(plan("approve_and_send", o).kind).toBe("block");
      expect((plan("send", o) as P.SendDispatch).options).toEqual({ waitForSession: true });
    }
    const disp = (o: P.SendDispatch["options"]) => ({ kind: "dispatch", options: o });
    expect(plan("approve_and_send")).toEqual(disp({ proposalReply: APP, waitForSession: false }));
    expect(plan("send")).toEqual(disp({ proposalReply: { cardIds: [C1] }, waitForSession: true }));
    const ask = { kind: "ask_first", cardId: C1, question: "Does this approve Plan A?" };
    expect(plan("send", { draftText: "ok restart" })).toEqual(ask);
    const asked = plan("send", { draftText: "ok restart", askedCardIds: new Set([C1]) });
    expect(asked.kind).toBe("dispatch");
    const titles = P.ASK_FIRST_ACTIONS.map((a) => a.title);
    expect(titles).toEqual(["Keep editing", "Just send", "Approve and send"]);
    const ch = [2, 1, 0, -1].map(P.askFirstChoice);
    expect(ch).toEqual(["approve_and_send", "just_send", "keep_editing", "keep_editing"]);
    const lk = [{ turnItemId: C1, runId: R1, card: card(false) }];
    const blk = { kind: "block", message: "Review running." };
    expect(plan("send", { draftText: "approved", listeningCards: lk })).toEqual(blk);
  });
  it("reports truthful unconfirmed state on outcomeUnknown and preserves server refusal", () => {
    const drop = fail(new RpcErr({ environmentId: E1, message: "x", outcomeUnknown: true }));
    const out = P.resolveSendOutcome(drop, APP, fmtErr);
    const msg = out.kind === "unconfirmed" ? out.message : "";
    expect(/could not confirm/i.test(msg) && !/nothing was approved|dropped/i.test(msg)).toBe(true);
    const pend = (d: string) => P.hasPendingCards(P.selectPendingCardIds(proj({ d })!), [C1]);
    expect([pend("pending"), pend("approved")]).toEqual([true, false]);
    const rej = new V2.OrchestrationV2DispatchCommandError({
      commandId: B.CommandId.make("c1"),
      commandType: "message.dispatch",
      message: "Already approved on desktop.",
      cause: new Error("ProposalCardAlreadyAnswered"),
    });
    const exp = { kind: "failed", message: "Already approved on desktop." };
    expect(P.resolveSendOutcome(fail(rej), APP, fmtErr)).toEqual(exp);
  });
  it("disables QueueSheet Edit for proposalAnswer and guest runs", () => {
    const qs = [{ proposalAnswer: true }, { guest: 1 }, { proposalAnswer: false }, undefined];
    expect(qs.map(P.isQueuedRunEditable)).toEqual([false, false, true, true]);
  });
});
