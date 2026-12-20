import type { WorkflowReviewMark } from "@t3tools/contracts";

const SEC_RE = /^(\d+(?:\.\d+)?)s?$/i;
const TC_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;
const nonNeg = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

export function parseReviewMarkSeconds(m: Pick<WorkflowReviewMark, "at" | "frame">): number | null {
  const raw = m.at?.trim();
  const sec = raw ? SEC_RE.exec(raw) : null;
  if (sec) return nonNeg(Number(sec[1]));
  const tc = raw ? TC_RE.exec(raw) : null;
  if (!tc) return null;
  const base = Number(tc[1]) * 60 + Number(tc[2]);
  return nonNeg(tc[3] !== undefined ? base * 60 + Number(tc[3]) : base + Number(tc[4] ?? 0));
}

export const formatReviewMarkLocation = (m: Pick<WorkflowReviewMark, "at" | "frame">) =>
  m.at?.trim() || (m.frame !== undefined && nonNeg(m.frame) !== null ? `f${m.frame}` : null);
