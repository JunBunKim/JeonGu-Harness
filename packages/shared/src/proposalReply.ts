import { collectAssistantCitations } from "./assistantCitations.ts";

export type ProposalReplyReading =
  | { readonly kind: "approve" }
  | { readonly kind: "request_changes"; readonly note: string }
  | { readonly kind: "close" }
  | { readonly kind: "none" };
type CardLike = { readonly decision: string };
export type ProposalReplyTurnItemRowLike<C extends CardLike = CardLike, I = string, R = string> = {
  readonly visibility?: "local" | "inherited" | "synthetic" | undefined;
  readonly item: {
    readonly id: I;
    readonly threadId: string;
    readonly runId: R | null;
    readonly type: string;
    /** When it was shown. `updatedAt` moves when the card's review is checked again. */
    readonly startedAt?: string | null | undefined;
    readonly proposalCard?: C | undefined;
  };
};
export type ListeningProposalCardLike<C extends CardLike = CardLike, I = string, R = string> = {
  readonly turnItemId: I;
  readonly runId: R;
  readonly card: C;
};
const LEAD_INS = new Set(["yeah", "yes", "yep", "ok", "okay", "sure"]);
const SINGLE_APPROVE =
  "approve|approved|i approve|approve it|approve this|go ahead|go ahead and run it|go ahead and do it|go ahead and fix it|do it|just do it|run it|just run it";
const APPROVE: Readonly<Record<number, ReadonlySet<string>>> = {
  1: new Set(SINGLE_APPROVE.split("|")),
  2: new Set(["approve both", "approved both"]),
  3: new Set(["approve all three", "approved all three"]),
};
const CLOSE = new Set(["reject", "park it", "drop it", "close it"]);
const CHANGES_RE = /^(?:request|needs)[ \t]+changes(?=$|[\s,:;.\-–—!])[\s,:;.\-–—!]*(.*)$/is;
const MULTI_RE = /^(?:approve|approved)\s+(?:both|all\s+three)(?=$|[\s,:;.!\-–—])/i;
const YES_RE =
  /^(?:approved?|i\s+approve|yes|yeah|yep|okay|ok|sure|go\s+ahead|do\s+it|just|run)(?=$|[\s,:;.!\-–—])/i;

function stripQuotedParts(text: string) {
  // Clients put Claude's effort prefix here. A reply chip stays: its words may answer that message.
  const lines = text.replace(/^\s*Ultrathink:\n/, "").split(/\r?\n/);
  const kept = lines.filter((l) => !/^\s*>/.test(l));
  const plain = kept.join("\n");
  let [cursor, out] = [0, ""];
  for (const m of collectAssistantCitations(plain)) {
    // Citation comments are user-authored text; only the quoted assistant excerpt is stripped.
    out += plain.slice(cursor, m.start) + (m.citation.comment ? ` ${m.citation.comment} ` : " ");
    cursor = m.end;
  }
  return {
    text: (out + plain.slice(cursor)).trim(),
    strippedBlockquote: kept.length < lines.length,
  };
}
export const stripQuotedAgentText = (text: string): string => stripQuotedParts(text).text;
const norm = (s: string) =>
  s.trim().replace(/[.!]$/, "").replace(/,/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
const stripAffixes = (s: string) => {
  const w = s.split(" ");
  const a = w[0] && LEAD_INS.has(w[0]) ? 1 : 0;
  return w.slice(a, w.length - a > 1 && w.at(-1) === "then" ? -1 : w.length).join(" ");
};
export function readProposalReply(text: string, listeningCount: number): ProposalReplyReading {
  if (!Number.isInteger(listeningCount) || listeningCount <= 0) return { kind: "none" };
  const { text: u, strippedBlockquote } = stripQuotedParts(text);
  if (!u || u.includes("?")) return { kind: "none" };
  const chg = listeningCount === 1 ? CHANGES_RE.exec(u) : null;
  if (chg) return { kind: "request_changes", note: (chg[1] ?? "").trim() };
  const n = norm(u);
  if (!n) return { kind: "none" };
  if (listeningCount === 1 && CLOSE.has(n)) return { kind: "close" };
  if (strippedBlockquote) return { kind: "none" };
  const key = listeningCount === 1 ? stripAffixes(n) : n;
  return APPROVE[listeningCount]?.has(key) ? { kind: "approve" } : { kind: "none" };
}
export function shouldConfirmProposalApproval(text: string, listeningCount: number): boolean {
  if (listeningCount !== 1 || readProposalReply(text, 1).kind !== "none") return false;
  const u = stripQuotedAgentText(text);
  return Boolean(u) && !u.includes("?") && !MULTI_RE.test(stripAffixes(norm(u))) && YES_RE.test(u);
}
const atOrAfter = (a: string, b: string) => {
  const [am, bm] = [Date.parse(a), Date.parse(b)];
  return Number.isNaN(am) || Number.isNaN(bm) ? a >= b : am >= bm;
};
export function selectListeningProposalCards<C extends CardLike, I = string, R = string>(input: {
  readonly threadId: string;
  readonly items: ReadonlyArray<ProposalReplyTurnItemRowLike<C, I, R>>;
  readonly runtimeRequests?: ReadonlyArray<{ readonly kind: string; readonly status: string }>;
  /** Secret requests are on the thread shell, not in `runtimeRequests`. */
  readonly hasPendingSecretRequest?: boolean;
  readonly heldQueuedUserMessages: ReadonlyArray<{ readonly createdAt?: string | null }>;
}): ReadonlyArray<ListeningProposalCardLike<C, I, R>> {
  if (input.hasPendingSecretRequest) return [];
  if (input.runtimeRequests?.some((r) => r.status === "pending" && r.kind !== "dynamic_tool_call"))
    return [];
  const held = input.heldQueuedUserMessages;
  if (held.some((m) => !m.createdAt)) return [];
  let [latestRunId, lastUser]: [R | null, number] = [null, -1];
  for (let i = 0; i < input.items.length; i += 1) {
    const { visibility, item } = input.items[i]!;
    if (visibility === "inherited" || item.threadId !== input.threadId) continue;
    if (item.runId !== null) latestRunId = item.runId;
    if (item.type === "user_message") lastUser = i;
  }
  if (latestRunId === null) return [];
  const out: Array<ListeningProposalCardLike<C, I, R>> = [];
  for (const { visibility, item } of input.items.slice(lastUser + 1)) {
    const card = item.type === "system_notice" ? item.proposalCard : undefined;
    if (
      visibility === "inherited" ||
      item.threadId !== input.threadId ||
      item.runId !== latestRunId ||
      card?.decision !== "pending"
    )
      continue;
    if (
      held.length &&
      (!item.startedAt || held.some((m) => atOrAfter(m.createdAt!, item.startedAt!)))
    )
      continue;
    out.push({ turnItemId: item.id, runId: latestRunId, card });
  }
  return out;
}
