import { collectAssistantCitations } from "./assistantCitations.ts";

export type ProposalReplyReading =
  | { readonly kind: "approve" }
  | { readonly kind: "request_changes"; readonly note: string }
  | { readonly kind: "close" }
  | { readonly kind: "none" };

const LEAD_INS = new Set(["yeah", "yes", "yep", "ok", "okay", "sure"]);
const SINGLE_APPROVE =
  "approve|approved|i approve|approve it|approve this|go ahead|go ahead and run it|go ahead and do it|go ahead and fix it|do it|just do it|run it|just run it";
const APPROVE_BY_COUNT: Readonly<Record<number, ReadonlySet<string>>> = {
  1: new Set(SINGLE_APPROVE.split("|")),
  2: new Set(["approve both", "approved both"]),
  3: new Set(["approve all three", "approved all three"]),
};
const CLOSE_PHRASES = new Set(["reject", "park it", "drop it", "close it"]);
const REQUEST_CHANGES_RE =
  /^(?:request|needs)[ \t]+changes(?=$|[\s,:;.\-–—!])[\s,:;.\-–—!]*(.*)$/is;
const MULTI_APPROVE_RE = /^(?:approve|approved)\s+(?:both|all\s+three)(?=$|[\s,:;.!\-–—])/i;
const YES_OPENER_RE =
  /^(?:approved?|yes|yeah|yep|okay|ok|sure|go\s+ahead|just|run)(?=$|[\s,:;.!\-–—])/i;

export function stripQuotedAgentText(text: string): string {
  const plain = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
  const citations = collectAssistantCitations(plain);
  if (citations.length === 0) return plain.trim();
  let cursor = 0;
  let out = "";
  for (const match of citations) {
    out += plain.slice(cursor, match.start);
    // Citation comments are user-authored text; only the quoted assistant excerpt is stripped.
    out += match.citation.comment !== undefined ? ` ${match.citation.comment} ` : " ";
    cursor = match.end;
  }
  return (out + plain.slice(cursor)).trim();
}

const normalize = (s: string) =>
  s.trim().replace(/[.!]$/, "").replace(/,/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

function stripApproveAffixes(normalized: string): string {
  const words = normalized.split(" ");
  const start = words[0] !== undefined && LEAD_INS.has(words[0]) ? 1 : 0;
  const end = words.length - start > 1 && words.at(-1) === "then" ? words.length - 1 : words.length;
  return words.slice(start, end).join(" ");
}

export function readProposalReply(text: string, listeningCount: number): ProposalReplyReading {
  if (!Number.isInteger(listeningCount) || listeningCount <= 0) return { kind: "none" };
  const unquoted = stripQuotedAgentText(text);
  if (!unquoted || unquoted.includes("?")) return { kind: "none" };
  const changes = listeningCount === 1 ? REQUEST_CHANGES_RE.exec(unquoted) : null;
  if (changes) return { kind: "request_changes", note: (changes[1] ?? "").trim() };
  const normalized = normalize(unquoted);
  if (!normalized) return { kind: "none" };
  if (listeningCount === 1 && CLOSE_PHRASES.has(normalized)) return { kind: "close" };
  return APPROVE_BY_COUNT[listeningCount]?.has(stripApproveAffixes(normalized))
    ? { kind: "approve" }
    : { kind: "none" };
}
export function shouldConfirmProposalApproval(text: string, listeningCount: number): boolean {
  if (listeningCount !== 1 || readProposalReply(text, 1).kind !== "none") return false;
  const unquoted = stripQuotedAgentText(text);
  return (
    Boolean(unquoted) &&
    !unquoted.includes("?") &&
    !MULTI_APPROVE_RE.test(stripApproveAffixes(normalize(unquoted))) &&
    YES_OPENER_RE.test(unquoted)
  );
}
