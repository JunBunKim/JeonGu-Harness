import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { lazy, Suspense } from "react";

import { DraftId } from "~/composerDraftStore";
import { isElectron } from "~/env";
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

const DISABLED_PANEL_FEATURES = {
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

const STATIC_TABS_PROPS = {
  mode: "inline" as const,
  open: true,
  widthStorageKey: "t3code:bots-review-panel-width",
  defaultWidth: 480,
  pendingSurfaceIds: new Set<string>(),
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
  ...DISABLED_PANEL_FEATURES,
};

function ReviewFilePanelOpen({
  environmentId,
  panelRef,
  surfaces,
  surface,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly panelRef: ScopedThreadRef;
  readonly surfaces: ReadonlyArray<RightPanelSurface>;
  readonly surface: Extract<RightPanelSurface, { kind: "file" }>;
  readonly cwd: string;
}) {
  const projects = useProjects();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors ?? [],
  );
  const normalizedCwd = normalizeProjectPathForComparison(cwd);
  const match = projects.find(
    (p) =>
      p.environmentId === environmentId &&
      normalizeProjectPathForComparison(p.workspaceRoot) === normalizedCwd,
  );
  return (
    <RightPanelTabs
      {...STATIC_TABS_PROPS}
      keybindings={keybindings}
      surfaces={surfaces}
      environmentId={environmentId}
      activeSurfaceId={surface.id}
      onActivate={(s) => store().activateSurface(panelRef, s.id)}
      onCloseSurface={(s) => store().closeSurface(panelRef, s.id)}
      onCloseSelectedSurfaces={(list) =>
        store().closeSurfaces(
          panelRef,
          list.map((s) => s.id),
        )
      }
      onCloseOtherSurfaces={(s) => store().closeOtherSurfaces(panelRef, s.id)}
      onCloseSurfacesToRight={(s) => store().closeSurfacesToRight(panelRef, s.id)}
      onCloseAllSurfaces={() => store().closeAllSurfaces(panelRef)}
      onMoveSurfaces={(ids, targetId) => store().moveSurfaces(panelRef, ids, targetId)}
    >
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={`${environmentId}:${normalizedCwd}`}
          environmentId={environmentId}
          cwd={cwd}
          projectName={match?.title ?? cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}
          projectId={match?.id}
          threadRef={panelRef}
          composerDraftTarget={BOTS_DRAFT_ID}
          keybindings={keybindings}
          availableEditors={availableEditors}
          openInShortcutEnabled
          relativePath={surface.relativePath}
          revealLine={surface.revealLine}
          revealRequestId={surface.revealRequestId}
          onOpenFile={(relPath, tabMode) => store().openFile(panelRef, relPath, undefined, tabMode)}
          onNavigateFolder={(relPath, trail, keep) =>
            store().navigateFolder(panelRef, surface.id, relPath, trail, keep)
          }
          folderTrail={surface.folderTrail}
          onPendingChange={NOOP}
          selectedFilePending={false}
          workspaceMutationId={null}
        />
      </Suspense>
    </RightPanelTabs>
  );
}

/** Per-(environmentId, projectRoot) right panel hosting untouched `FilePreviewPanel` for safe review items. */
export function ReviewFilePanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const target = useAtomValue(activeReviewPanelTargetAtom);
  const panelRef =
    target !== null && target.environmentId === environmentId
      ? makeBotsPanelRef(environmentId, target.cwd)
      : null;
  const panel = useRightPanelStore((s) => selectThreadRightPanelState(s.byThreadKey, panelRef));
  const selected = useRightPanelStore((s) =>
    selectSelectedRightPanelSurface(s.byThreadKey, panelRef),
  );
  if (!panelRef || !target || !panel.isOpen || selected?.kind !== "file") return null;
  return (
    <ReviewFilePanelOpen
      environmentId={environmentId}
      panelRef={panelRef}
      surfaces={panel.surfaces}
      surface={selected}
      cwd={target.cwd}
    />
  );
}
