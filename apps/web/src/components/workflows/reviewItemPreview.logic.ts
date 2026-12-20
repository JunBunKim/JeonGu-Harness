import type { WorkflowReviewMark } from "@t3tools/contracts";

const SEC_RE = /^(\d+(?:\.\d+)?)s?$/i;
const TC_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;
const nonNeg = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

export function parseReviewMarkSeconds(m: Pick<WorkflowReviewMark, "at" | "frame">): number | null {
  const raw = m.at?.trim();
  if (!raw) return null;
  const sec = SEC_RE.exec(raw);
  if (sec) return nonNeg(Number(sec[1]));
  const tc = TC_RE.exec(raw);
  if (!tc) return null;
  const h =
    tc[3] !== undefined
      ? Number(tc[1]) * 3600 + Number(tc[2]) * 60 + Number(tc[3])
      : Number(tc[1]) * 60 + Number(`${tc[2]}${tc[4] ?? ""}`);
  return nonNeg(h);
}

export const formatReviewMarkLocation = (m: Pick<WorkflowReviewMark, "at" | "frame">) =>
  m.at?.trim() || (m.frame !== undefined && nonNeg(m.frame) !== null ? `f${m.frame}` : null);
