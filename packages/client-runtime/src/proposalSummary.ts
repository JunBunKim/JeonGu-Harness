const FENCE_OPEN = /^[ \t]*(?:(`{3,})[^`]*$|(~{3,}))/u;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/u;
const H2 = /^##[ \t]+\S/u;
const SUMMARY_H2 = /^##[ \t]+Summary[ \t]*$/iu;

/**
 * A proposal draft as its `## Summary` section and everything else in order, or null unless it has
 * exactly one. Headings and fences read as the server's `ProposalGate` reads them.
 */
export function splitProposalSummary(
  body: string,
): { readonly summary: string; readonly rest: string } | null {
  let summary = "";
  let rest = "";
  let found = false;
  let inSummary = false;
  let fence: string | null = null;
  for (const line of body.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
    const text = line.replace(/\r?\n$/u, "");
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(text)?.[1];
      if (close?.startsWith(fence)) fence = null;
    } else {
      const open = FENCE_OPEN.exec(text);
      fence = open?.[1] ?? open?.[2] ?? null;
      if (H2.test(text)) {
        inSummary = SUMMARY_H2.test(text);
        if (inSummary && found) return null;
        found ||= inSummary;
      }
    }
    if (inSummary) summary += line;
    else rest += line;
  }
  return found ? { summary, rest } : null;
}
