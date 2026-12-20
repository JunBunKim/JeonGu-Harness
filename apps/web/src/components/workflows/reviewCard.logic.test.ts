import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  makeBotsPanelRef,
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

import {
  appendReviewCheckReviseNote,
  appendReviewItemTag,
  parseReviewCardData,
  pickDefaultTagItem,
  resolveSafeReviewFile,
} from "./reviewCard.logic";

const baseReview = {
  version: 1,
  projectRoot: "C:\\workspace\\demo\\",
  summary: "Staged two carousel frames for approval.",
  pinnedInputs: [{ path: "brief.md", label: "Brief" }],
  items: [
    {
      id: "slide-unchanged",
      path: ".jeongu/bot-staging/r1/slide-0.png",
      label: "Slide 0",
      status: "unchanged",
    },
    {
      id: "slide-changed",
      path: ".jeongu/bot-staging/r1/slide-1.png",
      targetPath: "drafts/slide-1.png",
      label: "Slide 1",
      status: "changed",
    },
  ],
  checks: [
    { label: "Dimensions", status: "pass", provenance: "cli", sourcePath: "checks/dims.json" },
    {
      label: "Typography",
      status: "fail",
      provenance: "blind_critic",
      detail: "Headline clips on right margin",
      targetItemId: "slide-changed",
    },
    { label: "Self note", status: "warn", provenance: "self_claim" },
  ],
} as const;

describe("reviewCard.logic", () => {
  it("parses valid review cards and flags unsafe paths across all path fields", () => {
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
    expect(parsed?.projectRoot).toBe("C:\\workspace\\demo");
    expect(parsed?.pinnedInputs.map((i) => i.pathSafe)).toEqual([false, true]);
    expect(parsed?.items.map((i) => [i.pathSafe, i.targetPathSafe])).toEqual([
      [true, true],
      [true, true],
      [false, false],
    ]);
    expect(parsed?.checks.map((c) => c.sourcePathSafe)).toEqual([true, true, true, false]);
  });

  it("preserves filesystem roots and retains review cards with empty projectRoot while refusing file open", () => {
    const posixRoot = parseReviewCardData({
      data: { review: { ...baseReview, projectRoot: "/" } },
    });
    expect(posixRoot?.projectRoot).toBe("/");
    expect(resolveSafeReviewFile(posixRoot!.projectRoot, "drafts/a.png")).toEqual({
      cwd: "/",
      relativePath: "drafts/a.png",
    });

    const winRoot = parseReviewCardData({
      data: { review: { ...baseReview, projectRoot: "C:\\" } },
    });
    expect(winRoot?.projectRoot).toBe("C:\\");
    expect(resolveSafeReviewFile(winRoot!.projectRoot, "drafts/a.png")).toEqual({
      cwd: "C:\\",
      relativePath: "drafts/a.png",
    });

    const blankRoot = parseReviewCardData({
      data: { review: { ...baseReview, projectRoot: "   " } },
    });
    expect(blankRoot).not.toBeNull();
    expect(blankRoot?.projectRoot).toBe("");
    expect(blankRoot?.summary).toBe(baseReview.summary);
    expect(resolveSafeReviewFile(blankRoot!.projectRoot, "drafts/a.png")).toBeNull();

    expect(parseReviewCardData(null)).toBeNull();
    expect(parseReviewCardData({ data: { review: { ...baseReview, version: 2 } } })).toBeNull();
  });

  it("refuses unsafe relative paths, skips unchanged items for default tag, and deduplicates revise notes", () => {
    expect(resolveSafeReviewFile("C:\\repo\\", "../escape.png")).toBeNull();
    expect(resolveSafeReviewFile("C:\\repo\\", "/abs.png")).toBeNull();

    const parsed = parseReviewCardData({ data: { review: baseReview } })!;
    expect(pickDefaultTagItem(parsed.items)?.id).toBe("slide-changed");
    expect(pickDefaultTagItem([parsed.items[0]!])?.id).toBe("slide-unchanged");

    const redacted = appendReviewItemTag("", {
      label: "Bad",
      path: "../secret.env",
      pathSafe: false,
    });
    expect(redacted).not.toContain("../secret.env");

    const prefill = appendReviewCheckReviseNote("", parsed.checks[1]!, parsed.items);
    expect(prefill).toContain("Slide 1");
    expect(prefill).toContain("Headline clips on right margin");
    expect(appendReviewCheckReviseNote(prefill, parsed.checks[1]!, parsed.items)).toBe(prefill);
  });

  it("isolates bots file-preview panel refs per (environmentId, projectRoot) and keeps them session-only", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const refA = makeBotsPanelRef(envA, "C:\\proj-a\\");
    const refB = makeBotsPanelRef(envA, "C:\\proj-b");
    const refEnvB = makeBotsPanelRef(envB, "C:\\proj-a");

    expect(scopedThreadKey(refA)).not.toBe(scopedThreadKey(refB));
    expect(scopedThreadKey(refA)).not.toBe(scopedThreadKey(refEnvB));

    const store = useRightPanelStore.getState();
    store.openFile(refA, "brief.md", undefined, "kept");
    store.openFile(refB, "brief.md", undefined, "preview");

    const stateA = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    const stateB = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB);
    expect(stateA.surfaces).toHaveLength(1);
    expect(stateA.surfaces[0]).toMatchObject({ kind: "file", relativePath: "brief.md" });
    expect("tabMode" in stateA.surfaces[0]!).toBe(false);
    expect(stateB.surfaces[0]).toMatchObject({
      kind: "file",
      relativePath: "brief.md",
      tabMode: "preview",
    });

    const persisted = migratePersistedRightPanelState({
      byThreadKey: { [scopedThreadKey(refA)]: stateA },
      threadPanelVisibilityByThreadKey: {},
    });
    expect(persisted.byThreadKey).toEqual({});

    store.closeAllSurfaces(refA);
    store.closeAllSurfaces(refB);
  });
});
