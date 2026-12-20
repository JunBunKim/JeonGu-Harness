import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { lazy, Suspense } from "react";
import { DraftId } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isTerminalFocused } from "~/lib/terminalFocus";
import {
  makeBotsPanelRef,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useProjects } from "~/state/entities";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { RightPanelTabs } from "../RightPanelTabs";
import { activeReviewPanelTargetAtom } from "./reviewCard.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const BOTS_DRAFT_ID = DraftId.make("bots-panel");
const NOOP = () => undefined;
const store = () => useRightPanelStore.getState();
export const reviewPanelPendingKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);
export function hasPendingReviewFiles(
  pendingKeys: ReadonlySet<string>,
  environmentId: EnvironmentId,
  projectRoot: string,
) {
  if (!projectRoot || pendingKeys.size === 0) return false;
  const p = `${environmentId}:${normalizeProjectPathForComparison(projectRoot)}:`;
  return [...pendingKeys].some((k) => k.startsWith(p));
}
const TABS_STATIC = {
  open: true,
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
  onCopyFilePath: NOOP,
  onAddBrowser: NOOP,
  onAddBrowserInProfile: NOOP,
  onAddTerminal: NOOP,
  onAddDiff: NOOP,
  onAddFiles: NOOP,
  onAddPullRequest: NOOP,
  onAddPullRequests: NOOP,
  onAddDevice: NOOP,
  browserAvailable: false,
  terminalAvailable: false,
  diffAvailable: false,
  filesAvailable: false,
  pullRequestAvailable: false,
  pullRequestsAvailable: false,
  deviceAvailable: false,
};

function ReviewFilePanelOpen(p: {
  environmentId: EnvironmentId;
  panelRef: ScopedThreadRef;
  surfaces: ReadonlyArray<RightPanelSurface>;
  surface: Extract<RightPanelSurface, { kind: "file" }>;
  cwd: string;
  workspaceMutationId: string | null;
}) {
  const inlineWide = useMediaQuery("xl");
  const projects = useProjects();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(p.environmentId),
    (c) => c?.availableEditors ?? [],
  );
  const pendingKeys = useAtomValue(reviewPanelPendingKeysAtom);
  const setPendingKeys = useAtomSet(reviewPanelPendingKeysAtom);
  const norm = normalizeProjectPathForComparison(p.cwd);
  const prefix = `${p.environmentId}:${norm}:`;
  const pendingIds = new Set(
    [...pendingKeys].flatMap((k) =>
      k.startsWith(prefix) ? [`file:${k.slice(prefix.length)}`] : [],
    ),
  );
  const match = projects.find(
    (x) =>
      x.environmentId === p.environmentId &&
      normalizeProjectPathForComparison(x.workspaceRoot) === norm,
  );
  const s = store();
  const ref = p.panelRef;
  const content = (
    <RightPanelTabs
      {...TABS_STATIC}
      mode={inlineWide ? "inline" : "sheet"}
      keybindings={keybindings}
      surfaces={p.surfaces}
      pendingSurfaceIds={pendingIds}
      environmentId={p.environmentId}
      activeSurfaceId={p.surface.id}
      onActivate={(x) => s.activateSurface(ref, x.id)}
      onCloseSurface={(x) => s.closeSurface(ref, x.id)}
      onCloseSelectedSurfaces={(xs) =>
        s.closeSurfaces(
          ref,
          xs.map((x) => x.id),
        )
      }
      onCloseOtherSurfaces={(x) => s.closeOtherSurfaces(ref, x.id)}
      onCloseSurfacesToRight={(x) => s.closeSurfacesToRight(ref, x.id)}
      onCloseAllSurfaces={() => s.closeAllSurfaces(ref)}
      onMoveSurfaces={(ids, tgt) => s.moveSurfaces(ref, ids, tgt)}
    >
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={`${p.environmentId}:${norm}`}
          environmentId={p.environmentId}
          cwd={p.cwd}
          projectName={match?.title ?? p.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? p.cwd}
          projectId={match?.id}
          threadRef={ref}
          composerDraftTarget={BOTS_DRAFT_ID}
          keybindings={keybindings}
          availableEditors={availableEditors}
          openInShortcutEnabled
          relativePath={p.surface.relativePath}
          revealLine={p.surface.revealLine}
          revealRequestId={p.surface.revealRequestId}
          onOpenFile={(rel, mode) => s.openFile(ref, rel, undefined, mode)}
          onNavigateFolder={(rel, tr, keep) => s.navigateFolder(ref, p.surface.id, rel, tr, keep)}
          folderTrail={p.surface.folderTrail}
          onPendingChange={(path, pending) =>
            setPendingKeys((prev) => {
              const key = `${prefix}${path}`;
              if (pending === prev.has(key)) return prev;
              const next = new Set(prev);
              return pending ? next.add(key) : (next.delete(key), next);
            })
          }
          selectedFilePending={pendingIds.has(p.surface.id)}
          workspaceMutationId={p.workspaceMutationId}
        />
      </Suspense>
    </RightPanelTabs>
  );
  return inlineWide ? (
    content
  ) : (
    <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[min(480px,100vw)] border-l bg-background shadow-xl">
      {content}
    </div>
  );
}

export function ReviewFilePanel(p: {
  environmentId: EnvironmentId;
  workspaceMutationId: string | null;
}) {
  const target = useAtomValue(activeReviewPanelTargetAtom);
  const panelRef =
    target?.environmentId === p.environmentId
      ? makeBotsPanelRef(p.environmentId, target.cwd)
      : null;
  const panel = useRightPanelStore((s) => selectThreadRightPanelState(s.byThreadKey, panelRef));
  const selected = useRightPanelStore((s) =>
    selectSelectedRightPanelSurface(s.byThreadKey, panelRef),
  );
  if (!panelRef || !target || !panel.isOpen || selected?.kind !== "file") return null;
  return (
    <ReviewFilePanelOpen
      {...p}
      panelRef={panelRef}
      surfaces={panel.surfaces}
      surface={selected}
      cwd={target.cwd}
    />
  );
}
