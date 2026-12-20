import type { WorkflowReviewMark } from "@t3tools/contracts";

const SEC_RE = /^(\d+(?:\.\d+)?)s?$/i;
const TC_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;
const nonNeg = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

export function parseReviewMarkSeconds(
  mark: Pick<WorkflowReviewMark, "at" | "frame">,
): number | null {
  const raw = mark.at?.trim();
  if (!raw) return null;
  const sec = SEC_RE.exec(raw);
  if (sec) return nonNeg(Number(sec[1]));
  const tc = TC_RE.exec(raw);
  return tc
    ? nonNeg(
        tc[3] !== undefined
          ? Number(tc[1]) * 3600 + Number(tc[2]) * 60 + Number(tc[3])
          : Number(tc[1]) * 60 + Number(`${tc[2]}${tc[4] ?? ""}`),
      )
    : null;
}

export const formatReviewMarkLocation = (mark: Pick<WorkflowReviewMark, "at" | "frame">) =>
  mark.at?.trim() ||
  (mark.frame !== undefined && nonNeg(mark.frame) !== null ? `f${mark.frame}` : null);
