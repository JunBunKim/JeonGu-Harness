import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthPreviewOperateScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectScript } from "@t3tools/contracts/project";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import { useRightPanelSheetLayout } from "../../hooks/useRightPanelSheetLayout";
import { useRightPanelSurfaceClose } from "../../hooks/useRightPanelSurfaceClose";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useThreadChatGitStatus, useWorkspaceVisit } from "../../hooks/useWorkspaceRevision";
import { shortcutLabelForCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { observeResize } from "../../lib/observeResize";
import { isPreviewFocused } from "../../lib/previewFocus";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import { projectScriptIdFromCommand } from "../../projectScripts";
import {
  selectThreadRightPanelState,
  shownOnBotPage,
  shownOnLockedBotPage,
  shownRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  useEnvironmentSupportsServerBrowser,
  useProject,
  useThreadWorkspace,
} from "../../state/entities";
import { useEnvironment, useEnvironmentConnected } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  useKnownTerminalSessions,
  useThreadRunningTerminalIds,
} from "../../state/terminalSessions";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { DeviceSetupDialogHost } from "../chat/ChatOverlayHosts";
import { ChatRightPanel } from "../chat/ChatRightPanel";
import { ChatTerminalDrawers } from "../chat/ChatTerminalDrawers";
import { ExpandedImageDialogHost } from "../chat/ExpandedImageDialog";
import {
  PanelLayoutControls,
  RightPanelMaximizeControl,
  ThreadPanelHeaderControl,
  WorkspaceTitlebarControls,
} from "../chat/PanelLayoutControls";
import { ThreadRightPanelSurfaceContent } from "../chat/ThreadWorkspaceReaders";
import { useChatShortcuts } from "../chat/useChatShortcuts";
import { type TerminalLaunchContext, useChatTerminalActions } from "../chat/useChatTerminalActions";
import { useRightPanelActions } from "../chat/useRightPanelActions";
import { recallCheckoutIsRepo } from "../ChatView.logic";
import { RightPanelTerminalReconciler } from "../PersistentThreadTerminals";
import { usePreviewSession } from "../preview/usePreviewSession";
import { LinkPullRequestDialogHost } from "../pullRequest/LinkPullRequestDialog";
import type { RightPanelTabsHandle } from "../RightPanelTabs";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup } from "../ui/popover";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { type BotPanelContext, BotPanelTabContent } from "./BotPanelTab";
import { useBotPanelCoordination } from "./jeonguPanelCoordination";
import { botToolsLock, type WorkspaceAccess } from "./jeonguWorkspaceDetails.logic";
import { reportBotWorkspaceError, useBotThreadTabs } from "./useBotThreadTabs";

export interface BotWorkspace {
  /** Whose panel, terminals and browser the page shows; null until it knows the folder. */
  readonly panelRef: ScopedThreadRef | null;
  /** The bot's current thread, which owns linked items, subagents and side chats. */
  readonly threadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly worktreePath: string | null;
  readonly access: Pick<WorkspaceAccess, "status" | "historical" | "checkoutLock">;
}

/** What the details card runs in this page; each is absent while the page cannot do it. */
export interface BotDetailsTools {
  readonly onRunScript: ((script: ProjectScript) => void) | undefined;
  readonly onOpenChanges: (() => void) | undefined;
}

const NO_ENVIRONMENT = EnvironmentId.make("no-bot-environment");
const NO_PENDING_FILES: ReadonlySet<string> = new Set();
const NO_COMPOSER: ComposerHandleRef = { current: null };
const NO_BRANCH_TOOLBAR: { readonly current: BranchToolbarHandle | null } = { current: null };
const DOCK_MIN_STAGE_WIDTH = 960;

function PreviewSessionSync({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(threadRef);
  return null;
}

/**
 * The frame of every Bot page: the thread view's details, terminal drawer and right panel around
 * the page's own body. While the folder is locked only the Bot tabs stay, and nothing can launch.
 */
export function BotWorkspaceShell(p: {
  readonly workspace: BotWorkspace;
  readonly botContext: BotPanelContext;
  readonly heading: ReactNode;
  /** Lets a heading with more than one line grow past the title bar. */
  readonly headerClassName?: string | undefined;
  readonly headingClassName?: string | undefined;
  readonly belowHeader?: ReactNode;
  readonly renderDetails: (tools: BotDetailsTools) => ReactNode;
  readonly canDockDetails: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const sidebar = useSidebar();
  const { panelRef, threadRef, projectId, worktreePath, access } = p.workspace;
  const environmentId = p.workspace.environmentId ?? NO_ENVIRONMENT;
  const panelKey = panelRef && scopedThreadKey(panelRef);

  const connected = useEnvironmentConnected(p.workspace.environmentId);
  const serverConfig = useEnvironment(p.workspace.environmentId)?.serverConfig ?? null;
  const settings = useEnvironmentSettings(environmentId);
  const openProject = useProject(
    projectId === null ? null : scopeProjectRef(environmentId, projectId),
  );
  const folder = useThreadWorkspace(panelRef);
  const pageLock = botToolsLock({
    ...access,
    connected: connected || p.workspace.environmentId === null,
  });
  const lock =
    pageLock ??
    (panelRef === null || folder === null || openProject === null
      ? msg("This project folder is not open here, so its tools are locked.")
      : null);
  const lockLabel = lock === null ? null : m(lock);
  const isShown = lock === null ? shownOnBotPage : shownOnLockedBotPage;
  const toolsRef = lock === null ? panelRef : null;
  const project = lock === null ? openProject : null;
  const cwd = project && (worktreePath ?? project.workspaceRoot);
  const scripts = project ? resolveProjectScripts(settings, project) : [];
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const serverBrowser = useEnvironmentSupportsServerBrowser(p.workspace.environmentId);
  const browserAvailable = toolsRef !== null && (isPreviewSupportedInRuntime() || serverBrowser);

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, toolsRef),
  );
  const terminalTarget = {
    environmentId: toolsRef?.environmentId ?? null,
    threadId: toolsRef?.threadId ?? null,
  };
  const runningTerminalIds = useThreadRunningTerminalIds(terminalTarget);
  const knownSessions = useKnownTerminalSessions(terminalTarget);
  const sessions = (knownSessions ?? []).filter(
    (session) => session.target.threadId === terminalTarget.threadId,
  );
  const terminalLabelsById = new Map(
    sessions.map(({ target, state }) => [
      target.terminalId,
      resolveTerminalSessionLabel(target.terminalId, state.summary, m),
    ]),
  );

  const storedPanel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, panelRef),
  );
  const panel = shownRightPanelState(storedPanel, isShown);
  const panelOpen = panel.isOpen && panelRef !== null;
  const activeSurface = panelOpen
    ? (panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId) ?? null)
    : null;
  const maximized = panelOpen && panel.maximized === true;
  const sheet = useRightPanelSheetLayout() && !maximized;
  const animations = usePanelAnimationSettings();
  const presence = usePanelPresence(
    panelOpen,
    storedPanel,
    animations.active,
    panelKey,
    animations.durationMs,
  );
  const renderedPanel = presence.value && shownRightPanelState(presence.value, isShown);
  const renderedSurfaces = renderedPanel?.surfaces ?? [];
  const renderedSurface =
    renderedSurfaces.find((surface) => surface.id === renderedPanel?.activeSurfaceId) ?? null;
  const controlsAtRoot = presence.present && !sheet;
  const inlinePanelOpen = panelOpen && !sheet;
  useBotPanelCoordination(panelRef, panelOpen);

  const threadDetailRef = toolsRef === null ? null : threadRef;
  const visit = useWorkspaceVisit({
    threadKey: toolsRef && panelKey,
    detailRef: threadDetailRef,
    unloaded: false,
  });
  const workspace = { detailRef: threadDetailRef, visit };
  const gitStatus = useThreadChatGitStatus(environmentId, cwd, workspace) ?? null;
  const isRepo = gitStatus?.isRepo ?? recallCheckoutIsRepo(environmentId, cwd) ?? true;
  const diffAvailable = project !== null && (isRepo || (project.trackedFolders?.length ?? 0) > 0);
  const threadTabs = useBotThreadTabs(threadDetailRef, project, gitStatus);

  const [launchContext, setLaunchContext] = useState<TerminalLaunchContext | null>(null);
  if (
    launchContext !== null &&
    (launchContext.threadId !== toolsRef?.threadId ||
      !terminalUiState.terminalOpen ||
      (cwd === launchContext.cwd && worktreePath === launchContext.worktreePath))
  ) {
    setLaunchContext(null);
  }
  const terminals = useChatTerminalActions({
    environmentId,
    composerRef: NO_COMPOSER,
    terminalUiState,
    activeThreadId: toolsRef?.threadId ?? null,
    activeThreadRef: toolsRef,
    activeThreadWorktreePath: worktreePath,
    activeProject: project,
    activeRightPanelSurface: activeSurface,
    runningTerminalIds,
    activeServerOrderedTerminalIds: sessions.map((session) => session.target.terminalId),
    activeTerminalLabelsById: terminalLabelsById,
    panelTerminalIds: new Set(
      panel.surfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : [])),
    ),
    canReuseTerminal: knownSessions !== null,
    gitCwd: cwd,
    setTerminalUiLaunchContext: setLaunchContext,
    setThreadError: (_threadId, error) => reportBotWorkspaceError(error),
  });
  const actions = useRightPanelActions({
    activeThreadRef: panelRef,
    activeProject: project,
    activeRightPanelSurface: activeSurface,
    isShown,
    serverSettings: serverConfig?.settings ?? null,
    pullRequestPanelTarget: threadTabs.pullRequestTarget,
    threadPanelPresentation: "popover",
    isServerThread: threadDetailRef !== null,
    embedded: false,
    diffAvailable,
    browserAvailable,
    canOperatePreview: canOperatePreview && toolsRef !== null,
    diffOpen: activeSurface?.kind === "diff",
    previewPanelOpen: activeSurface?.kind === "preview",
    rightPanelOpen: panelOpen,
    canMaximizeRightPanel: panelOpen,
    rightPanelMaximized: maximized,
    supportsPullRequests: serverConfig !== null,
    pullRequestsSurfaceAvailable: threadTabs.linkedItemsAvailable,
    subagentsSurfaceAvailable: threadTabs.subagentsAvailable,
    gitCwd: cwd,
    activeProjectCwd: project?.workspaceRoot ?? null,
    onDiffPanelOpen: undefined,
  });
  const close = useRightPanelSurfaceClose({ threadRef: panelRef, terminalLabelsById, isShown });
  const openInMainView = useOpenSurfaceInMainView(threadDetailRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes a pending maximize request from the right panel store once the panel can maximize
  useEffect(() => {
    if (!panelOpen || panelRef === null) return;
    const store = useRightPanelStore.getState();
    if (store.consumeMaximizeRequest(panelRef)) store.setMaximized(panelRef, true);
  }, [panelOpen, panelRef]);

  const pendingFilesKey = cwd === null ? null : `${environmentId}:${cwd}`;
  const [pendingFiles, setPendingFiles] = useState<{
    key: string | null;
    ids: ReadonlySet<string>;
  }>({ key: null, ids: NO_PENDING_FILES });
  const pendingFileIds = pendingFiles.key === pendingFilesKey ? pendingFiles.ids : NO_PENDING_FILES;
  const onFilePendingChange = useStableCallback((relativePath: string, pending: boolean) => {
    const id = `file:${relativePath}`;
    setPendingFiles((current) => {
      const ids = current.key === pendingFilesKey ? current.ids : NO_PENDING_FILES;
      if (ids.has(id) === pending) return current;
      const next = new Set(ids);
      if (pending) next.add(id);
      else next.delete(id);
      return { key: pendingFilesKey, ids: next };
    });
  });

  const [detailsDocked, setDetailsDocked] = useLocalStorage(
    "t3code:jeongu-details-docked",
    true,
    Schema.Boolean,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsHandle] = useState(PopoverCreateHandle);
  const [detailsAnchor, setDetailsAnchor] = useState<HTMLDivElement | null>(null);
  const [stageFitsDock, setStageFitsDock] = useState(false);
  const measureStage = (stage: HTMLDivElement | null) => {
    if (!stage) return;
    setStageFitsDock(stage.clientWidth >= DOCK_MIN_STAGE_WIDTH);
    return observeResize(stage, ([entry]) => {
      if (entry) setStageFitsDock(entry.contentRect.width >= DOCK_MIN_STAGE_WIDTH);
    });
  };
  const detailsPresentation =
    p.canDockDetails && stageFitsDock && !panelOpen ? "inline" : "popover";
  if (detailsPresentation === "inline" && detailsOpen) setDetailsOpen(false);
  const detailsArea = workspaceAreaProps("details", 3, gt`Workspace details`);
  const toggleDetails = useStableCallback(() => {
    if (detailsPresentation === "inline") setDetailsDocked((docked) => !docked);
    else setDetailsOpen((open) => !open);
  });
  const details = () =>
    p.renderDetails({
      onRunScript:
        project && canOperateTerminal
          ? (script) => {
              setDetailsOpen(false);
              void terminals.runProjectScriptStable(script);
            }
          : undefined,
      onOpenChanges: diffAvailable
        ? () => {
            setDetailsOpen(false);
            actions.openChangesFromThreadPanelStable();
          }
        : undefined,
    });

  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const tabsRef = useRef<RightPanelTabsHandle>(null);
  const closeActiveSurface = useStableCallback(() => {
    if (tabsRef.current?.closeSelectedTabs()) return;
    if (activeSurface) close.closeSurface(activeSurface);
  });
  const getShortcutContext = useStableCallback((target?: EventTarget | null) => ({
    terminalFocus: getTerminalFocusOwner(document) !== null,
    terminalOpen: terminalUiState.terminalOpen,
    previewFocus: isPreviewFocused(document),
    previewOpen: activeSurface?.kind === "preview",
    rightPanelOpen: panelOpen,
    editableFocus: isEditableFocused(target === undefined ? document.activeElement : target),
    modelPickerOpen: false,
    composerFocus: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  }));
  useChatShortcuts({
    enabled: true,
    keybindings,
    scriptKeybindings: serverConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext,
    threadFindActive: false,
    threadFindKey: null,
    composerRef: NO_COMPOSER,
    branchToolbarRef: NO_BRANCH_TOOLBAR,
    closeThreadFind: () => undefined,
    commands: {
      ...(toolsRef === null
        ? {}
        : { ...terminals.shortcuts, "diff.toggle": actions.shortcuts["diff.toggle"] }),
      ...(panelRef === null
        ? {}
        : {
            "rightPanel.toggle": actions.shortcuts["rightPanel.toggle"],
            "rightPanel.toggleMaximized": actions.shortcuts["rightPanel.toggleMaximized"],
          }),
      "rightPanel.close": ({ event }) => {
        if (!activeSurface) return false;
        if (!event.repeat) closeActiveSurface();
      },
      "threadPanel.toggle": () => toggleDetails(),
    },
    fallback: (command) => {
      const id = projectScriptIdFromCommand(command);
      const script = canOperateTerminal ? scripts.find((entry) => entry.id === id) : undefined;
      return script ? () => void terminals.runProjectScriptStable(script) : undefined;
    },
  });
  const { toggleRightPanelStable, toggleRightPanelMaximizedStable } = actions;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a focused desktop browser page forwards these chords as menu actions
  useEffect(
    () =>
      window.desktopBridge?.onMenuAction((action) => {
        if (action === "rightPanel.toggle") toggleRightPanelStable();
        else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
        else if (action === "rightPanel.close") closeActiveSurface();
      }),
    [toggleRightPanelStable, toggleRightPanelMaximizedStable, closeActiveSurface],
  );

  const terminalShortcut = (command: Parameters<typeof shortcutLabelForCommand>[1]) =>
    shortcutLabelForCommand(keybindings, command, {
      context: { terminalFocus: true, terminalOpen: terminalUiState.terminalOpen },
    }) ?? undefined;
  const terminalShortcutLabels = {
    splitShortcutLabel: terminalShortcut("terminal.split"),
    splitVerticalShortcutLabel: terminalShortcut("terminal.splitVertical"),
    newShortcutLabel: terminalShortcut("terminal.new"),
    closeShortcutLabel: terminalShortcut("terminal.close"),
  };
  const maximizeShortcutLabel = shortcutLabelForCommand(keybindings, "rightPanel.toggleMaximized");
  const controlProps = {
    terminalAvailable: project !== null,
    terminalOpen: terminalUiState.terminalOpen,
    terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
    threadPanelOpen: detailsPresentation === "inline" ? detailsDocked : detailsOpen,
    threadPanelPresentation: detailsPresentation,
    threadPanelPopoverHandle: detailsHandle,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: panelRef !== null,
    rightPanelOpen: panelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    ...(lockLabel === null
      ? {}
      : { terminalUnavailableLabel: lockLabel, rightPanelUnavailableLabel: lockLabel }),
    onToggleTerminal: terminals.toggleTerminalVisibilityStable,
    onToggleThreadPanel: toggleDetails,
    onToggleRightPanel: toggleRightPanelStable,
  } as const;
  const controls = (
    <PanelLayoutControls {...controlProps} showThreadPanelControl={!inlinePanelOpen} />
  );
  const titlebarControls = (
    <WorkspaceTitlebarControls
      showMaximizeControl={!sheet}
      rightPanelOpen={panelOpen}
      animationsActive={animations.active}
      maximized={maximized}
      onToggleMaximized={toggleRightPanelMaximizedStable}
      maximizeShortcutLabel={maximizeShortcutLabel}
    >
      {controls}
    </WorkspaceTitlebarControls>
  );
  const [layoutElement, setLayoutElement] = useState<HTMLDivElement | null>(null);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <div
        ref={setLayoutElement}
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
      >
        <DeviceSetupDialogHost threadKey={toolsRef && panelKey} threadRef={toolsRef} />
        {controlsAtRoot ? titlebarControls : null}
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
            maximized ? "w-0 flex-none" : "flex-1",
          )}
          inert={maximized}
        >
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={isElectron && !inlinePanelOpen}
            className={cn(
              "relative border-b",
              p.headerClassName,
              // Windows draws its own buttons in the title bar, so a narrow window has no room for
              // the heading beside them and the panel controls.
              "max-sm:wco:h-auto! max-sm:wco:max-h-none! max-sm:wco:pt-(--workspace-topbar-height)! max-sm:wco:pr-(--workspace-gutter-end)! max-sm:wco:pb-1.5 max-sm:wco:pl-(--workspace-gutter-start)!",
            )}
          >
            {!controlsAtRoot && !(sheet && panelOpen) ? titlebarControls : null}
            {inlinePanelOpen ? <ThreadPanelHeaderControl {...controlProps} /> : null}
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-2",
                inlinePanelOpen ? "pr-10" : "pr-24 max-sm:wco:pr-0",
                p.headingClassName,
              )}
            >
              {!sidebar.open && !sidebar.isMobile && (
                <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
                  <ChevronRightIcon className="size-3.5" />
                  <T context="button that opens the sidebar">Sidebar</T>
                </Button>
              )}
              {p.heading}
            </div>
          </WorkspacePageHeader>
          {p.belowHeader}
          <div ref={measureStage} className="flex min-h-0 min-w-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div ref={setDetailsAnchor} />
              {p.children}
            </div>
            {detailsPresentation === "inline" && detailsDocked && (
              <aside
                {...detailsArea}
                className="min-h-0 w-(--thread-details-panel-width) shrink-0 py-3 pe-3"
              >
                {details()}
              </aside>
            )}
          </div>
          <Popover handle={detailsHandle} open={detailsOpen} onOpenChange={setDetailsOpen}>
            <PopoverPopup
              anchor={detailsAnchor}
              side="bottom"
              align="end"
              collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
              variant="panel"
              padding="none"
              {...detailsArea}
              role="dialog"
            >
              <div className="max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))] overflow-y-auto rounded-2xl">
                {detailsPresentation === "popover" ? details() : null}
              </div>
            </PopoverPopup>
          </Popover>
          {toolsRef && canOperatePreview && serverBrowser ? (
            <PreviewSessionSync threadRef={toolsRef} />
          ) : null}
          <ChatTerminalDrawers
            activeThreadKey={toolsRef && panelKey}
            activeTerminalOpen={terminalUiState.terminalOpen}
            composerHeight={0}
            launchContext={launchContext}
            onTerminalOpenChange={terminals.setTerminalOpenStable}
            toggleShortcutLabel={terminalShortcut("terminal.toggle")}
            {...terminalShortcutLabels}
            keybindings={keybindings}
          />
          {toolsRef ? <RightPanelTerminalReconciler threadRef={toolsRef} /> : null}
        </div>
        {presence.present && panelRef ? (
          <ChatRightPanel
            ref={tabsRef}
            threadRef={panelRef}
            sheet={sheet}
            workspaceLayoutElement={layoutElement}
            widthStorageKey={
              settings.sharedPanelWidth ? undefined : `t3code:preview-panel-width:${panelKey}`
            }
            sheetAnimationDurationMs={animations.active ? animations.durationMs : 0}
            onCloseSheet={actions.closePreviewPanelStable}
            open={panelOpen}
            keybindings={keybindings}
            getShortcutContext={getShortcutContext}
            maximized={maximized}
            layoutControls={
              panelOpen ? (
                <div className="mr-px flex items-center gap-1">
                  <RightPanelMaximizeControl
                    maximized={maximized}
                    onToggle={toggleRightPanelMaximizedStable}
                    shortcutLabel={maximizeShortcutLabel}
                  />
                  {controls}
                </div>
              ) : null
            }
            surfaces={renderedSurfaces}
            selectionScope={panelKey}
            environmentId={panelRef.environmentId}
            activeSurfaceId={renderedSurface?.id ?? null}
            pendingSurfaceIds={pendingFileIds}
            terminalLabelsById={terminalLabelsById}
            onActivate={actions.activateRightPanelSurfaceStable}
            onKeepFile={actions.keepFileSurfaceStable}
            onCloseSurface={close.closeSurface}
            onCloseSelectedSurfaces={close.closeSelectedSurfaces}
            onCloseOtherSurfaces={close.closeOtherSurfaces}
            onCloseSurfacesToRight={close.closeSurfacesToRight}
            onCloseAllSurfaces={close.closeAllSurfaces}
            onOpenInMainView={openInMainView}
            onRenameDevice={(surfaceId, title) =>
              useRightPanelStore
                .getState()
                .renameDevice(
                  panelRef,
                  surfaceId,
                  title,
                  m(msg({ context: "a simulator or emulator" })`Device`),
                )
            }
            onMoveSurfaces={actions.moveRightPanelSurfacesStable}
            onCopyFilePath={actions.copyRightPanelFilePathStable}
            onAddBotTab={(tab) => useRightPanelStore.getState().openBotTab(panelRef, tab)}
            workspaceDisabledReason={lockLabel}
            onAddBrowser={() => actions.createBrowserSurface()}
            onAddBrowserInProfile={actions.createBrowserSurfaceStable}
            onDuplicateBrowser={actions.duplicateBrowserSurfaceStable}
            onAddTerminal={terminals.addTerminalSurfaceStable}
            onAddDiff={actions.addDiffSurfaceStable}
            onAddFiles={actions.addFilesSurfaceStable}
            onAddPullRequest={actions.addPullRequestSurfaceStable}
            onAddPullRequests={threadDetailRef ? actions.addPullRequestsSurfaceStable : undefined}
            onAddDevice={actions.addDeviceSurfaceStable}
            onAddSubagents={threadDetailRef ? actions.addSubagentsSurfaceStable : undefined}
            onAddWork={threadDetailRef ? actions.addWorkSurfaceStable : undefined}
            onAddSideChat={threadTabs.sideChatsOffered ? threadTabs.openSideChat : undefined}
            browserAvailable={canOperatePreview && browserAvailable}
            terminalAvailable={project !== null && canOperateTerminal}
            diffAvailable={diffAvailable}
            filesAvailable={project !== null}
            pullRequestAvailable={threadTabs.pullRequestTarget !== null}
            pullRequestsAvailable={threadTabs.linkedItemsAvailable}
            deviceAvailable={toolsRef !== null}
            subagentsAvailable={threadTabs.subagentsAvailable}
            subagentsStatus={threadTabs.subagentsStatus}
            sideChatAvailable={threadTabs.sideChatsOffered}
            sideChatDisabledReason={
              threadTabs.sideChatWaitsForWorktree
                ? gt`Available once the thread's worktree is set up.`
                : null
            }
          >
            <ThreadRightPanelSurfaceContent
              surface={renderedSurface}
              surfaces={renderedSurfaces}
              activeSurfaceId={activeSurface?.id ?? null}
              threadRef={panelRef}
              serverThreadRef={panelRef}
              environmentId={panelRef.environmentId}
              visible={panelOpen}
              composerDraftTarget={null}
              keybindings={keybindings}
              previewScripts={project ? scripts : undefined}
              workspace={workspace}
              filesHead={gitStatus?.headSha ?? gitStatus?.refName ?? null}
              getShortcutContext={getShortcutContext}
              renderBotTab={(tab) => <BotPanelTabContent tab={tab} context={p.botContext} />}
              onCloseSurface={close.closeSurface}
              sideChatParentPanel={{
                hostRef: panelRef,
                openToolDiff: actions.onOpenToolDiffStable,
                runShellCommand: terminals.runShellCommandStable,
                hasComposer: false,
              }}
              onBackToSubagents={
                threadTabs.subagentsAvailable ? actions.addSubagentsSurfaceStable : undefined
              }
              onOpenInMainView={openInMainView}
              terminal={{
                launchContext,
                keybindings,
                onSplitTerminal: terminals.splitPanelTerminalStable,
                onSplitTerminalVertical: terminals.splitPanelTerminalVerticalStable,
                onNewTerminal: terminals.addTerminalSurfaceStable,
                onActiveTerminalChange: terminals.activatePanelTerminalStable,
                onCloseTerminal: terminals.closePanelTerminalStable,
                ...terminalShortcutLabels,
              }}
              pullRequest={{
                capabilityKnown: serverConfig !== null,
                supported: serverConfig !== null,
                projectId,
                pullRequests: threadTabs.pullRequests,
                linkedPullRequest: threadTabs.linkedPullRequest,
                branchPullRequest: threadTabs.branchPullRequest,
                onBack:
                  threadTabs.pullRequests.length > 1
                    ? actions.addPullRequestsSurfaceStable
                    : undefined,
              }}
              issuesSupported={serverConfig?.environment.capabilities.issues === true}
              files={{
                projectId: project?.id,
                projectName: project?.title ?? null,
                workspaceRoot: cwd ?? undefined,
                availableEditors: serverConfig?.availableEditors ?? [],
                pendingSurfaceIds: pendingFileIds,
                onOpenFile: actions.openFileSurfaceStable,
                onPendingChange: onFilePendingChange,
              }}
            />
          </ChatRightPanel>
        ) : null}
        {threadDetailRef ? <LinkPullRequestDialogHost /> : null}
        <ExpandedImageDialogHost threadKey={panelKey ?? ""} />
      </div>
    </SidebarInset>
  );
}
