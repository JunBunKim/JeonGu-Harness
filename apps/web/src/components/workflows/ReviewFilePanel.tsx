import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { Suspense } from "react";
import { DraftId } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { isTerminalFocused } from "~/lib/terminalFocus";
import * as RightPanel from "~/rightPanelStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import {
  projectFileComparisonKey as pendingReviewFileKey,
  useUnsavedProjectFileKeys,
} from "../files/projectFilesQueryState";
import { RightPanelTabs } from "../RightPanelTabs";
import {
  activeReviewPanelTargetAtom,
  reviewItemByPanelPathAtom,
  type ReviewCardData,
} from "./reviewCard.logic";
import { ReviewItemPreview } from "./ReviewItemPreview";

const NOOP = () => undefined;
const normRel = (p: string) => p.replaceAll("\\", "/").replace(/^\.\//u, "");
const store = () => RightPanel.useRightPanelStore.getState();
const idOf = (x: { readonly id: string }) => x.id;
const activeKeys = (raw: ReadonlySet<string>) =>
  new Set(
    [...raw].flatMap((k) => {
      const [e, r, p] = k.split("\0");
      return e && r && p ? [pendingReviewFileKey(e, r, p)] : [];
    }),
  );
function reviewFileKeys(e: EnvironmentId, review: ReviewCardData) {
  const keys = new Set<string>();
  const add = (path: string) => keys.add(pendingReviewFileKey(e, review.projectRoot, path));
  for (const item of review.items) {
    if (item.pathSafe) add(item.path);
    if (item.beforeSafe && item.before) add(item.before);
  }
  for (const input of review.pinnedInputs) if (input.pathSafe) add(input.path);
  return keys;
}
export function reviewFilesSaveToken(
  savedRevisions: ReadonlyMap<string, number>,
  environmentId: EnvironmentId,
  review: ReviewCardData,
) {
  if (!review.projectRoot || savedRevisions.size === 0) return 0;
  let token = 0;
  for (const key of reviewFileKeys(environmentId, review)) token += savedRevisions.get(key) ?? 0;
  return token;
}
export const hasPendingReviewFiles = (
  raw: ReadonlySet<string>,
  e: EnvironmentId,
  r: ReviewCardData | null,
) => {
  if (!r?.projectRoot || raw.size === 0) return false;
  const active = activeKeys(raw);
  for (const key of reviewFileKeys(e, r)) if (active.has(key)) return true;
  return false;
};
const INBOX_RESERVED_WIDTH = 340 + 480;
const DEFAULT_PANEL_WIDTH = 440;
const TABS_STATIC = {
  previewSessions: {},
  desktopByTabId: {},
  terminalLabelsById: new Map<string, string>(),
  getShortcutContext: () => ({
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  }),
  browserAvailable: false,
  terminalAvailable: false,
  diffAvailable: false,
  filesAvailable: false,
  pullRequestAvailable: false,
  pullRequestsAvailable: false,
  deviceAvailable: false,
  onCopyFilePath: (relativePath: string) => {
    void navigator.clipboard?.writeText(relativePath);
  },
  onAddBrowser: NOOP,
  onAddBrowserInProfile: NOOP,
  onAddTerminal: NOOP,
  onAddDiff: NOOP,
  onAddFiles: NOOP,
  onAddPullRequest: NOOP,
  onAddPullRequests: NOOP,
  onAddDevice: NOOP,
};

export function useReviewSheetState(
  envId: EnvironmentId,
  qKey: string | null,
  containerWidth: number,
  listHidden: boolean,
) {
  const t = useAtomValue(activeReviewPanelTargetAtom);
  const byPanel = useAtomValue(reviewItemByPanelPathAtom);
  const cwd = qKey && t?.environmentId === envId && t.questionKey === qKey ? t.cwd : null;
  const ref = cwd && qKey ? RightPanel.makeReviewPanelRef(envId, `${cwd}:${qKey}`) : null;
  const { isOpen, surfaces, activeSurfaceId } = RightPanel.useRightPanelStore((s) =>
    RightPanel.selectThreadRightPanelState(s.byThreadKey, ref),
  );
  const sel = surfaces.find((x) => x.id === activeSurfaceId) ?? surfaces[0];
  // A saved width can shrink to fit. Only the default width determines when to switch modes.
  const inline = !listHidden && containerWidth >= INBOX_RESERVED_WIDTH + DEFAULT_PANEL_WIDTH;
  const panel =
    ref && cwd && qKey && isOpen && sel?.kind === "file"
      ? {
          cwd,
          itemIdByPath: byPanel[`${envId}:${cwd}:${qKey}`],
          ref,
          surfaces,
          sf: sel,
          inline,
          containerWidth,
          environmentId: envId,
          activeQuestionKey: qKey,
        }
      : null;
  return {
    panel,
    open: panel !== null && !inline,
    close: () => ref && store().closeAllSurfaces(ref),
  };
}

export function ReviewFilePanel(p: {
  panel: NonNullable<ReturnType<typeof useReviewSheetState>["panel"]>;
  activeReview?: ReviewCardData | null;
  workspaceMutationId: string | null;
}) {
  const gt = useGT();
  const {
    environmentId: e,
    activeQuestionKey: qk,
    cwd,
    itemIdByPath,
    ref,
    surfaces,
    sf,
    inline,
    containerWidth,
  } = p.panel;
  const { width, handlers } = useResizableWidth({
    storageKey: "t3code:bots-review-panel-width",
    defaultWidth: DEFAULT_PANEL_WIDTH,
    minWidth: 320,
    maxWidth: Math.max(320, containerWidth - INBOX_RESERVED_WIDTH),
    edge: "left",
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const editors = useAtomValue(serverEnvironment.configValueAtom(e));
  const unsaved = useUnsavedProjectFileKeys();
  const active = activeKeys(unsaved);
  const pendingIds = new Set(
    surfaces
      .filter((x) => x.kind === "file" && active.has(pendingReviewFileKey(e, cwd, x.relativePath)))
      .map(idOf),
  );
  const rawSf = sf.relativePath.replaceAll("\\", "/");
  const [relNorm, items, selId] = [
    normRel(sf.relativePath),
    p.activeReview?.items ?? [],
    itemIdByPath?.[sf.id],
  ];
  const same = (i: ReviewCardData["items"][number], exact: boolean) =>
    i.pathSafe && (exact ? i.path.replaceAll("\\", "/") === rawSf : normRel(i.path) === relNorm);
  const matchedItem =
    selId === null
      ? null
      : ([true, false]
          .map((ex) => items.find((i) => (selId === undefined || i.id === selId) && same(i, ex)))
          .find(Boolean) ?? null);
  const beforePending = Boolean(
    matchedItem?.before &&
    matchedItem.beforeSafe &&
    active.has(pendingReviewFileKey(e, cwd, matchedItem.before)),
  );
  const s = store();
  const content = (
    <RightPanelTabs
      {...TABS_STATIC}
      mode={inline ? "inline" : "sheet"}
      inlineSize={{ width, handlers, observeRow: () => NOOP }}
      keybindings={keybindings}
      surfaces={surfaces}
      pendingSurfaceIds={pendingIds}
      environmentId={e}
      activeSurfaceId={sf.id}
      onActivate={(x) => s.activateSurface(ref, x.id)}
      onCloseSurface={(x) => s.closeSurface(ref, x.id)}
      onCloseSelectedSurfaces={(xs) => s.closeSurfaces(ref, xs.map(idOf))}
      onCloseOtherSurfaces={(x) => s.closeOtherSurfaces(ref, x.id)}
      onCloseSurfacesToRight={(x) => s.closeSurfacesToRight(ref, x.id)}
      onCloseAllSurfaces={() => s.closeAllSurfaces(ref)}
    >
      <Suspense fallback={null}>
        <ReviewItemPreview
          previewKey={`${e}:${normPath(cwd)}:${qk}`}
          environmentId={e}
          cwd={cwd}
          projectName={cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}
          threadRef={ref}
          composerDraftTarget={DraftId.make(`review-file:${e}:${qk}`)}
          keybindings={keybindings}
          availableEditors={editors?.availableEditors ?? []}
          openInShortcutEnabled
          relativePath={sf.relativePath}
          revealLine={sf.revealLine}
          revealRequestId={sf.revealRequestId}
          onOpenFile={(rel, mode) => s.openFile(ref, rel, undefined, mode)}
          onNavigateFolder={(rel, tr, keep) => s.navigateFolder(ref, sf.id, rel, tr, keep)}
          folderTrail={sf.folderTrail}
          onPendingChange={NOOP}
          selectedFilePending={pendingIds.has(sf.id)}
          beforeFilePending={beforePending}
          workspaceMutationId={p.workspaceMutationId}
          item={matchedItem}
        />
      </Suspense>
    </RightPanelTabs>
  );
  if (inline) return content;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt`Review file preview`}
      tabIndex={-1}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[min(560px,90vw)] border-l bg-background shadow-xl"
    >
      {content}
    </div>
  );
}
