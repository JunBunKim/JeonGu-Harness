import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { useClosedViewStore } from "~/closedViewStore";
import {
  isPreviewFileSurface,
  makeReviewPanelRef,
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

import * as FileState from "../files/projectFilesQueryState";
import * as Panel from "./ReviewFilePanel";
import {
  appendReviewCheckReviseNote,
  appendReviewItemTag,
  effectiveReviewCoverage as coverage,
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
      before: "original/slide-1.png",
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
  it("requires consistent server coverage and revisions to claim a match or drift", () => {
    const audit = { enforcementTier: "host_enforced", freshThread: true };
    const current = { coverage: "current", checkedRevisionHash: "a" } as const;
    const earlier = { ...current, coverage: "earlier_version" } as const;
    const evidence = { ...baseReview.checks[1], ...audit, ...current };
    const review = { ...baseReview, checks: [evidence] };
    const [check] = parseReviewCardData({ data: { review } })!.checks;
    expect(check).toMatchObject(evidence);
    expect(coverage(current, "b", false)).toBe("unknown");
    expect(coverage({ coverage: "current" }, "a", false)).toBe("unknown");
    expect(coverage({ checkedRevisionHash: "a" }, "a", false)).toBe("unknown");
    expect(coverage({ ...current, coverage: "unknown" }, "a", false)).toBe("unknown");
    expect(coverage(earlier, "a", false)).toBe("unknown");
    expect(coverage(earlier, null, false)).toBe("unknown");
    expect(coverage({ coverage: "earlier_version" }, "a", false)).toBe("unknown");
  });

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
    const [e, w, p] = [EnvironmentId.make("e"), "C:/workspace/demo", "/d"];
    const has = (r = parsed) =>
      Panel.hasPendingReviewFiles(FileState.getUnsavedProjectFileKeys(), e, r);
    const saved = () =>
      Panel.reviewFilesSaveToken(FileState.getSavedProjectFileRevisions(), e, parsed);
    const start = saved();
    const px = parseReviewCardData({ data: { review: { ...baseReview, projectRoot: p } } })!;
    FileState.setProjectFileQueryData(e, w, "BRIEF.md", "a", "");
    FileState.setProjectFileQueryData(e, w, "brief.md", "b", "");
    FileState.confirmProjectFileQueryData(e, w, "BRIEF.md", "a");
    expect(has()).toBe(true);
    FileState.confirmProjectFileQueryData(e, w, "brief.md", "b");
    expect(has()).toBe(false);
    expect(saved()).toBe(start + 2);
    for (const path of ["original/slide-1.png", "unrelated.md"]) {
      FileState.setProjectFileQueryData(e, w, path, "new", "");
      FileState.confirmProjectFileQueryData(e, w, path, "new");
    }
    expect(saved()).toBe(start + 3);
    FileState.setProjectFileQueryData(e, p, "BRIEF.md", "x", "");
    expect(has(px)).toBe(false);
    FileState.setProjectFileQueryData(e, p, "brief.md", "y", "");
    expect(has(px)).toBe(true);
    FileState.clearProjectFileQueryData(e, p, "BRIEF.md");
    FileState.clearProjectFileQueryData(e, p, "brief.md");
    expect(has(px)).toBe(false);
  });

  it("isolates review file-preview panel refs per (environmentId, projectRoot) and keeps them session-only", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const refA = makeReviewPanelRef(envA, "C:\\proj-a\\");
    const refB = makeReviewPanelRef(envA, "C:\\proj-b");
    const refEnvB = makeReviewPanelRef(envB, "C:\\proj-a");

    expect(scopedThreadKey(refA)).not.toBe(scopedThreadKey(refB));
    expect(scopedThreadKey(refA)).not.toBe(scopedThreadKey(refEnvB));

    const realRef = { environmentId: envA, threadId: ThreadId.make("real-thread") };
    const [kA, kR] = [scopedThreadKey(refA), scopedThreadKey(realRef)];
    useClosedViewStore.setState({ entries: [] });
    const store = useRightPanelStore.getState();
    store.openFile(refA, "brief.md", undefined, "kept");
    store.openFile(refB, "brief.md", undefined, "preview");
    store.setThreadPanelOpen(refA, "inline", false);
    store.setThreadPanelOpen(realRef, "inline", false);
    store.openFile(realRef, "src/app.ts", undefined, "kept");
    const stateA = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    const stateB = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB);
    expect([stateA.surfaces.length, isPreviewFileSurface(stateA.surfaces[0]!)]).toEqual([1, false]);
    expect([stateB.surfaces[0]?.kind, isPreviewFileSurface(stateB.surfaces[0]!)]).toEqual([
      "file",
      true,
    ]);
    const partialize = () =>
      useRightPanelStore.persist.getOptions().partialize!(useRightPanelStore.getState()) as {
        byThreadKey: Record<string, unknown>;
        threadPanelVisibilityByThreadKey: Record<string, unknown>;
      };
    const openPart = partialize();
    expect([openPart.byThreadKey[kA], openPart.byThreadKey[kR] !== undefined]).toEqual([
      undefined,
      true,
    ]);
    expect([
      openPart.threadPanelVisibilityByThreadKey[kA],
      openPart.threadPanelVisibilityByThreadKey[kR] !== undefined,
    ]).toEqual([undefined, true]);
    store.closeAllSurfaces(refA);
    store.closeAllSurfaces(refB);
    expect(useClosedViewStore.getState().entries).toEqual([]);
    store.closeAllSurfaces(realRef);
    expect(useClosedViewStore.getState().entries).toHaveLength(1);
    const closedPart = partialize();
    expect([
      closedPart.threadPanelVisibilityByThreadKey[kA],
      closedPart.threadPanelVisibilityByThreadKey[kR] !== undefined,
    ]).toEqual([undefined, true]);
    const vis = { inlineOpen: false, popoverOpen: false };
    const migrated = migratePersistedRightPanelState({
      byThreadKey: { [kA]: stateA },
      threadPanelVisibilityByThreadKey: { [kA]: vis, [kR]: vis },
    });
    expect([migrated.byThreadKey, Object.keys(migrated.threadPanelVisibilityByThreadKey)]).toEqual([
      {},
      [kR],
    ]);
    store.removeThread(realRef);
    useClosedViewStore.setState({ entries: [] });
  });
});
