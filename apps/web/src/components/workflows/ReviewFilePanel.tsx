import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { lazy, Suspense } from "react";
import { DraftId } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isTerminalFocused } from "~/lib/terminalFocus";
import * as RightPanel from "~/rightPanelStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { RightPanelTabs } from "../RightPanelTabs";
import { activeReviewPanelTargetAtom, type ReviewCardData } from "./reviewCard.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const NOOP = () => undefined;
const store = () => RightPanel.useRightPanelStore.getState();
const idOf = (x: { readonly id: string }) => x.id;
const toggleKey = (prev: ReadonlySet<string>, k: string, on: boolean) =>
  on === prev.has(k) ? prev : new Set(on ? [...prev, k] : [...prev].filter((x) => x !== k));
export const makeBotsReviewDraftId = (envId: EnvironmentId, qKey: string) =>
  DraftId.make(`bots-review:${envId}:${qKey}`);
export const reviewPanelPendingKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);
export const pendingReviewFileKey = (envId: EnvironmentId, root: string, rel: string) => {
  const segs = rel.replaceAll("\\", "/").split("/");
  const clean = segs.filter((s) => s && s !== ".").join("/");
  return `${envId}:${normPath(`${root.replace(/[\\/]+$/u, "")}/${clean}`)}`;
};
export const hasPendingReviewFiles = (
  keys: ReadonlySet<string>,
  envId: EnvironmentId,
  review: ReviewCardData | null,
) => {
  if (!review?.projectRoot || keys.size === 0) return false;
  return [...review.items, ...review.pinnedInputs].some(
    (f) => f.pathSafe && keys.has(pendingReviewFileKey(envId, review.projectRoot, f.path)),
  );
};
const TABS_STATIC = {
  widthStorageKey: "t3code:bots-review-panel-width",
  defaultWidth: 440,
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
  onCopyFilePath: NOOP,
  onAddBrowser: NOOP,
  onAddBrowserInProfile: NOOP,
  onAddTerminal: NOOP,
  onAddDiff: NOOP,
  onAddFiles: NOOP,
  onAddPullRequest: NOOP,
  onAddPullRequests: NOOP,
  onAddDevice: NOOP,
};

function useActiveReviewPanel(envId: EnvironmentId, qKey: string | null) {
  const t = useAtomValue(activeReviewPanelTargetAtom);
  const cwd = qKey && t?.environmentId === envId && t.questionKey === qKey ? t.cwd : null;
  const ref = cwd && qKey ? RightPanel.makeBotsPanelRef(envId, `${cwd}:${qKey}`) : null;
  const { isOpen, surfaces, activeSurfaceId } = RightPanel.useRightPanelStore((s) =>
    RightPanel.selectThreadRightPanelState(s.byThreadKey, ref),
  );
  const sel = surfaces.find((x) => x.id === activeSurfaceId) ?? surfaces[0];
  return { cwd, ref, surfaces, sf: ref && cwd && isOpen && sel?.kind === "file" ? sel : null };
}
export const useReviewSheetState = (envId: EnvironmentId, qKey: string | null) => {
  const wide = useMediaQuery("xl");
  const { ref, sf } = useActiveReviewPanel(envId, qKey);
  return { open: !wide && sf !== null, close: () => ref && store().closeAllSurfaces(ref) };
};
export function ReviewFilePanel(p: {
  environmentId: EnvironmentId;
  activeQuestionKey: string | null;
  workspaceMutationId: string | null;
}) {
  const gt = useGT();
  const inlineWide = useMediaQuery("xl");
  const { cwd, ref, surfaces, sf } = useActiveReviewPanel(p.environmentId, p.activeQuestionKey);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const editors = useAtomValue(serverEnvironment.configValueAtom(p.environmentId));
  const [pendingKeys, setPendingKeys] = useAtom(reviewPanelPendingKeysAtom);
  if (!sf || !ref || !cwd || !p.activeQuestionKey) return null;
  const k = (r: string) => pendingReviewFileKey(p.environmentId, cwd, r);
  const pendingIds = new Set(
    surfaces.filter((x) => x.kind === "file" && pendingKeys.has(k(x.relativePath))).map(idOf),
  );
  const s = store();
  const content = (
    <RightPanelTabs
      {...TABS_STATIC}
      mode={inlineWide ? "inline" : "sheet"}
      keybindings={keybindings}
      surfaces={surfaces}
      pendingSurfaceIds={pendingIds}
      environmentId={p.environmentId}
      activeSurfaceId={sf.id}
      onActivate={(x) => s.activateSurface(ref, x.id)}
      onCloseSurface={(x) => s.closeSurface(ref, x.id)}
      onCloseSelectedSurfaces={(xs) => s.closeSurfaces(ref, xs.map(idOf))}
      onCloseOtherSurfaces={(x) => s.closeOtherSurfaces(ref, x.id)}
      onCloseSurfacesToRight={(x) => s.closeSurfacesToRight(ref, x.id)}
      onCloseAllSurfaces={() => s.closeAllSurfaces(ref)}
    >
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={`${p.environmentId}:${normPath(cwd)}:${p.activeQuestionKey}`}
          environmentId={p.environmentId}
          cwd={cwd}
          projectName={cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}
          threadRef={ref}
          composerDraftTarget={makeBotsReviewDraftId(p.environmentId, p.activeQuestionKey)}
          keybindings={keybindings}
          availableEditors={editors?.availableEditors ?? []}
          openInShortcutEnabled
          relativePath={sf.relativePath}
          revealLine={sf.revealLine}
          revealRequestId={sf.revealRequestId}
          onOpenFile={(rel, mode) => s.openFile(ref, rel, undefined, mode)}
          onNavigateFolder={(rel, tr, keep) => s.navigateFolder(ref, sf.id, rel, tr, keep)}
          folderTrail={sf.folderTrail}
          onPendingChange={(path, on) => setPendingKeys((prev) => toggleKey(prev, k(path), on))}
          selectedFilePending={pendingIds.has(sf.id)}
          workspaceMutationId={p.workspaceMutationId}
        />
      </Suspense>
    </RightPanelTabs>
  );
  if (inlineWide) return content;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt`Review file preview`}
      tabIndex={-1}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[min(480px,100vw)] border-l bg-background shadow-xl"
    >
      {content}
    </div>
  );
}
