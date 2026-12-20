import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  appendReviewCheckReviseNote,
  appendReviewItemTag,
  parseReviewCardData,
  pickDefaultTagItem,
  REVIEW_PROVENANCE_META,
  resolveSafeReviewFile,
} from "./reviewCard.logic";

const baseReview = {
  version: 1,
  projectRoot: "C:\\workspace\\demo\\",
  summary: "Staged two carousel frames for approval.",
  pinnedInputs: [{ path: "brief.md", label: "Brief" }],
  items: [
    {
      id: "slide-1",
      path: ".jeongu/bot-staging/r1/slide-1.png",
      targetPath: "drafts/slide-1.png",
      label: "Slide 1",
      status: "changed",
    },
    {
      id: "slide-2",
      path: ".jeongu/bot-staging/r1/slide-2.png",
      label: "Slide 2",
      status: "unchanged",
    },
  ],
  checks: [
    { label: "Dimensions", status: "pass", provenance: "cli", sourcePath: "checks/dims.json" },
    {
      label: "Typography",
      status: "fail",
      provenance: "blind_critic",
      detail: "Headline clips on right margin",
      targetItemId: "slide-1",
    },
    { label: "Self note", status: "warn", provenance: "self_claim" },
  ],
} as const;

describe("reviewCard.logic", () => {
  it("parses valid review card data and flags unsafe paths across all path fields", () => {
    const parsed = parseReviewCardData({
      data: {
        review: {
          ...baseReview,
          pinnedInputs: [{ path: "../secrets.env" }, { path: "brief.md" }],
          items: [
            ...baseReview.items,
            {
              id: "bad",
              path: "%2e%2e/outside.png",
              targetPath: "/etc/passwd",
              label: "Bad",
              status: "flagged",
            },
          ],
          checks: [
            ...baseReview.checks,
            {
              label: "Bad src",
              status: "warn",
              provenance: "cli",
              sourcePath: "C:/Windows/win.ini",
            },
          ],
        },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.projectRoot).toBe("C:/workspace/demo");
    expect(parsed?.pinnedInputs.map((i) => i.pathSafe)).toEqual([false, true]);
    expect(parsed?.items.map((i) => [i.pathSafe, i.targetPathSafe])).toEqual([
      [true, true],
      [true, true],
      [false, false],
    ]);
    expect(parsed?.checks.map((c) => c.sourcePathSafe)).toEqual([true, true, true, false]);
  });

  it("rejects malformed or wrong-version payloads", () => {
    expect(parseReviewCardData(null)).toBeNull();
    expect(parseReviewCardData({ data: { review: { ...baseReview, version: 2 } } })).toBeNull();
    expect(
      parseReviewCardData({ data: { review: { ...baseReview, projectRoot: "   " } } }),
    ).toBeNull();
  });

  it("blocks opening unsafe paths and formats tag/revise notes without auto-submitting", () => {
    expect(resolveSafeReviewFile("C:\\repo\\", "drafts/a.png")).toEqual({
      cwd: "C:/repo",
      relativePath: "drafts/a.png",
    });
    expect(resolveSafeReviewFile("C:/repo", "../escape.png")).toBeNull();
    expect(resolveSafeReviewFile("C:/repo", "/abs.png")).toBeNull();

    const parsed = parseReviewCardData({ data: { review: baseReview } })!;
    expect(pickDefaultTagItem(parsed.items)?.id).toBe("slide-1");
    expect(appendReviewItemTag("", parsed.items[0]!)).toBe(
      "[Slide 1] (.jeongu/bot-staging/r1/slide-1.png) ",
    );
    expect(appendReviewItemTag("Existing", { label: "Bad", path: "../x", pathSafe: false })).toBe(
      "Existing\n[Bad] (unsafe path) ",
    );

    const prefill = appendReviewCheckReviseNote("", parsed.checks[1]!, parsed.items);
    expect(prefill).toBe("Revise (Typography · Slide 1): Headline clips on right margin");
    expect(appendReviewCheckReviseNote(prefill, parsed.checks[1]!, parsed.items)).toBe(prefill);
    expect(mSource(REVIEW_PROVENANCE_META.cli.label)).toBe("CLI verified");
    expect(mSource(REVIEW_PROVENANCE_META.blind_critic.label)).toBe("Blind critic");
    expect(mSource(REVIEW_PROVENANCE_META.self_claim.label)).toBe("Self-reported");
  });
});
