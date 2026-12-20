import type { WorkflowReviewMark } from "@t3tools/contracts";

const SEC_RE = /^(\d+(?:\.\d+)?)s?$/i;
const TC_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;
const nonNeg = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

export function parseReviewMarkSeconds(
  mark: Pick<WorkflowReviewMark, "at" | "frame">,
  fps?: number,
): number | null {
  const raw = mark.at?.trim();
  if (raw) {
    const sec = SEC_RE.exec(raw);
    if (sec) return nonNeg(Number(sec[1]));
    const tc = TC_RE.exec(raw);
    if (tc) {
      return nonNeg(
        tc[3] !== undefined
          ? Number(tc[1]) * 3600 + Number(tc[2]) * 60 + Number(tc[3])
          : Number(tc[1]) * 60 + Number(`${tc[2]}${tc[4] ?? ""}`),
      );
    }
  }
  const { frame: f } = mark;
  return f !== undefined &&
    nonNeg(f) !== null &&
    fps !== undefined &&
    Number.isFinite(fps) &&
    fps > 0
    ? f / fps
    : null;
}

export function formatReviewMarkLocation(
  mark: Pick<WorkflowReviewMark, "at" | "frame">,
): string | null {
  const at = mark.at?.trim();
  if (at) return at;
  return mark.frame !== undefined && nonNeg(mark.frame) !== null ? `f${mark.frame}` : null;
}
