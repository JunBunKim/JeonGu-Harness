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
import {
  makeBotsPanelRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { RightPanelTabs } from "../RightPanelTabs";
import { activeReviewPanelTargetAtom, type ReviewCardData } from "./reviewCard.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const NOOP = () => undefined;
const store = () => useRightPanelStore.getState();
const idOf = (x: { readonly id: string }) => x.id;
const toggleKey = (prev: ReadonlySet<string>, k: string, on: boolean) =>
  on === prev.has(k) ? prev : new Set(on ? [...prev, k] : [...prev].filter((x) => x !== k));
export const makeBotsReviewDraftId = (envId: EnvironmentId, qKey: string) =>
  DraftId.make(`bots-review:${envId}:${qKey}`);
export const reviewPanelPendingKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);
const normRel = (p: string) => {
  const parts = p.replaceAll("\\", "/").split("/");
  return parts.filter((s) => s !== "" && s !== ".").join("/");
};
export const hasPendingReviewFiles = (
  keys: ReadonlySet<string>,
  envId: EnvironmentId,
  review: ReviewCardData | null,
) => {
  if (!review?.projectRoot || keys.size === 0) return false;
  const pfx = `${envId}:${normPath(review.projectRoot)}:`;
  const ok = new Set(
    [...review.items, ...review.pinnedInputs].flatMap((f) => (f.pathSafe ? [normRel(f.path)] : [])),
  );
  return [...keys].some((k) => k.startsWith(pfx) && ok.has(normRel(k.slice(pfx.length))));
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
  const ref = cwd && qKey ? makeBotsPanelRef(envId, `${cwd}:${qKey}`) : null;
  const p = useRightPanelStore((s) => selectThreadRightPanelState(s.byThreadKey, ref));
  const sel = p.surfaces.find((x) => x.id === p.activeSurfaceId) ?? p.surfaces[0];
  return {
    cwd,
    ref,
    surfaces: p.surfaces,
    sf: ref && cwd && p.isOpen && sel?.kind === "file" ? sel : null,
  };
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
  const prefix = `${p.environmentId}:${normPath(cwd)}:`;
  const pendingIds = new Set<string>();
  for (const k of pendingKeys)
    if (k.startsWith(prefix)) pendingIds.add(`file:${k.slice(prefix.length)}`);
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
          key={`${prefix}${p.activeQuestionKey}`}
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
          onPendingChange={(path, on) =>
            setPendingKeys((prev) => toggleKey(prev, `${prefix}${path}`, on))
          }
          selectedFilePending={pendingIds.has(sf.id)}
          workspaceMutationId={p.workspaceMutationId}
        />
      </Suspense>
    </RightPanelTabs>
  );
  return inlineWide ? (
    content
  ) : (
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
