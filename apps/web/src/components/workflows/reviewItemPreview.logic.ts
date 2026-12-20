import type { WorkflowReviewMark } from "@t3tools/contracts";

const SECONDS_PATTERN = /^(\d+(?:\.\d+)?)s?$/i;
const TIMECODE_PATTERN = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;

/** Parses a marker timestamp (`"0:04"`, `"1:02:03.5"`, `"12.5s"`) or frame index (with known `fps`) into seconds. */
export function parseReviewMarkSeconds(
  mark: Pick<WorkflowReviewMark, "at" | "frame">,
  fps?: number,
): number | null {
  const raw = mark.at?.trim();
  if (raw) {
    const sec = SECONDS_PATTERN.exec(raw);
    if (sec) {
      const value = Number(sec[1]);
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
    const tc = TIMECODE_PATTERN.exec(raw);
    if (tc) {
      if (tc[3] !== undefined) {
        const value = Number(tc[1]) * 3600 + Number(tc[2]) * 60 + Number(tc[3]);
        return Number.isFinite(value) && value >= 0 ? value : null;
      }
      const value = Number(tc[1]) * 60 + Number(`${tc[2]}${tc[4] ?? ""}`);
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
  }
  const f = mark.frame;
  if (
    f !== undefined &&
    Number.isFinite(f) &&
    f >= 0 &&
    fps !== undefined &&
    Number.isFinite(fps) &&
    fps > 0
  ) {
    return f / fps;
  }
  return null;
}

export function formatReviewMarkLocation(
  mark: Pick<WorkflowReviewMark, "at" | "frame">,
): string | null {
  const at = mark.at?.trim();
  if (at) return at;
  if (mark.frame !== undefined && Number.isFinite(mark.frame) && mark.frame >= 0) {
    return `f${mark.frame}`;
  }
  return null;
}
