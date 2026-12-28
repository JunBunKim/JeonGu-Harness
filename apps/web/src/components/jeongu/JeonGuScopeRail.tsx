import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  MouseSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { RegistryContext } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchRecency } from "@t3tools/client-runtime/state/thread-search";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Code2Icon, PlusIcon } from "lucide-react";
import {
  cloneElement,
  memo,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useContext,
} from "react";
import { openCommandPalette } from "../../commandPaletteBus";
import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { draftHasContent, useNewThreadHandler } from "../../hooks/useHandleNewThread";
import {
  getClientSettings,
  persistClientSettingsPatch,
  useClientSettings,
} from "../../hooks/useSettings";
import { readNewThreadProjectRef } from "../../lib/newThreadProject";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { readThreadShell } from "../../state/entities";
import { readLastUsedThread } from "../../state/lastUsedThreads";
import { readWithOlderSettled, readWithUnlistedThread } from "../../state/olderSettledShelf";
import { useProjectThreadAttention } from "../../state/projectThreadAttention";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { openableThreadKeys, recentThreadList } from "../recentThreads/recentThreadVisits.logic";
import { resolveScopedNewThreadProjectRef } from "../Sidebar.logic";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  type Attention,
  partitionRailProjects,
  reorderRailProjects,
  sumAttention,
} from "./jeonguScopeRail.logic";
import { chooseProject, readChosenProject } from "./projectScope";
import { useRailProjects } from "./useRailProjects";
import {
  useJeonGuProjectContextMenu,
  useSetRailProjectHidden,
} from "./useJeonGuProjectContextMenu";
import { useChosenProject } from "./useProjectScope";

const pipLabel = (gt: ReturnType<typeof useGT>, name: string, { needsYou, active }: Attention) =>
  needsYou > 0
    ? gt`${{ name }} · ${{ needsYou }} waiting`
    : active > 0
      ? gt`${{ name }} · ${{ active }} active`
      : name;

function ScopePip({ needsYou, active }: Attention) {
  if (needsYou <= 0 && active <= 0) return null;
  return (
    <span
      aria-hidden="true"
      data-scope-pip={needsYou > 0 ? "needs-you" : "active"}
      className={cn(
        "pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-sidebar",
        needsYou > 0 ? "bg-warning" : "bg-info",
      )}
    />
  );
}

// Only the last click on the bar opens something: an earlier one can still wait for its thread.
let latestRailClick = 0;
function startRailClick() {
  latestRailClick += 1;
  const click = latestRailClick;
  return () => click === latestRailClick;
}

function useRailNavigation() {
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const newThread = useNewThreadHandler();
  // From the address: matches still name the page being left while the next one loads.
  const readTarget = () =>
    resolveThreadRouteTarget(router.getMatchedRoutes(router.latestLocation.pathname).routeParams);
  const readDraft = (draftId: DraftId) => useComposerDraftStore.getState().getDraftSession(draftId);
  /** No thread is open, or only a new one the user has not written in or sent. */
  const isPageBlank = () => {
    const target = readTarget();
    if (target?.kind !== "draft") return target === null;
    const draft = readDraft(target.draftId);
    return draft !== null && draft.promotedTo == null && !draftHasContent(target.draftId);
  };
  /**
   * The thread last used in `projects`, or anywhere for null, also one the thread list leaves out.
   * Once that one is gone, the most recent one there.
   */
  const findLastThread = async (projects: ReadonlyArray<ScopedProjectRef> | null) => {
    const { visibleThreadShellsAtom, liveNavigationThreadShellsAtom } = environmentThreadShells;
    const isThere = ({ environmentId, projectId }: EnvironmentThreadShell) =>
      projects?.some((p) => p.environmentId === environmentId && p.projectId === projectId) ?? true;
    const readOpenable = () =>
      openableThreadKeys(registry.get(visibleThreadShellsAtom).filter(isThere));
    const lastUsed = readLastUsedThread(projects);
    const readLastUsed = () =>
      lastUsed && readOpenable().has(scopedThreadKey(lastUsed)) ? lastUsed : null;
    const readMostRecent = () => {
      const candidates = registry.get(liveNavigationThreadShellsAtom).map((thread) => ({
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        recentUse: threadRecentUse(threadSearchRecency(thread)),
      }));
      const [key] = recentThreadList([], readOpenable(), candidates).keys;
      return key === undefined ? null : parseScopedThreadKey(key);
    };
    return (
      readLastUsed() ??
      (lastUsed && (await readWithUnlistedThread(lastUsed, readLastUsed))) ??
      readMostRecent() ??
      (projects && (await readWithOlderSettled(projects, readMostRecent)))
    );
  };
  const openLastThread = async (
    projects: ReadonlyArray<ScopedProjectRef> | null,
    scope: string | undefined,
    openWithoutThread: () => void,
  ) => {
    const isLatestClick = startRailClick();
    const wasBlank = isPageBlank();
    // The app replaces entries itself; any other history action is the user moving on, which wins.
    let movedOn = false;
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") movedOn = true;
    });
    const last = await findLastThread(projects);
    stopWatchingHistory();
    const startedWriting = wasBlank && !isPageBlank();
    if (movedOn || startedWriting || !isLatestClick()) return;
    if (last === null) return openWithoutThread();
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(last),
      search: { scope },
    });
  };
  const showEveryThread = () => {
    if (readTarget() === null) {
      void openLastThread(null, undefined, () => void router.navigate({ to: "/" }));
      return;
    }
    startRailClick();
    if (readChosenProject(router) !== undefined) chooseProject(router, undefined);
  };
  const openProject = (group: SidebarProjectSnapshot) => {
    const target = readTarget();
    const open =
      target?.kind === "draft"
        ? readDraft(target.draftId)
        : target && readThreadShell(target.threadRef);
    const isOpen = group.memberProjectRefs.some(
      (ref) => ref.environmentId === open?.environmentId && ref.projectId === open.projectId,
    );
    if (isOpen) chooseProject(router, group.projectKey);
    if (isOpen && !isPageBlank()) {
      startRailClick();
      return;
    }
    void openLastThread(group.memberProjectRefs, group.projectKey, () => {
      if (isOpen) return;
      const first = resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [group],
        viewed: null,
      });
      if (first) void newThread(readNewThreadProjectRef(first), { choose: true });
    });
  };
  return { showEveryThread, openProject };
}

function RailItem({
  active = false,
  itemKey,
  label,
  render,
  onClick,
  children,
}: {
  readonly active?: boolean;
  readonly itemKey: string;
  readonly label: string;
  readonly render?: ReactElement<Record<string, unknown>> | undefined;
  readonly onClick?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const btn = cloneElement(render ?? <button type="button" onClick={onClick} />, {
    "aria-current": active ? "page" : undefined,
    "aria-label": label,
    "data-active": active ? "true" : "false",
    "data-scope-rail-item": itemKey,
    className: cn(
      "relative grid size-[34px] shrink-0 cursor-pointer place-items-center rounded-(--tile-radius) border border-sidebar-border bg-secondary/70 text-xs font-semibold hover:rounded-(--tile-active-radius) hover:border-ring [&>svg]:size-4",
      active && "rounded-(--tile-active-radius) border-primary bg-accent text-accent-foreground",
    ),
  });
  return (
    <SharedTooltipTrigger label={label} side="right" render={btn}>
      {active && (
        <span className="absolute -left-[7px] top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-primary" />
      )}
      {children}
    </SharedTooltipTrigger>
  );
}

interface Project extends Attention {
  readonly projectKey: string;
  readonly displayName: string;
  readonly pinned: boolean;
  readonly group: SidebarProjectSnapshot;
}

function RailFavicon({ group, className }: { group: SidebarProjectSnapshot; className: string }) {
  return (
    <ProjectFavicon
      project={group}
      fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
      className={className}
    />
  );
}

function RailTileSlot({
  id,
  onContextMenu,
  children,
}: {
  readonly id: string;
  readonly onContextMenu: (event: MouseEvent) => void;
  readonly children: ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      onContextMenu={onContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
      // Images start a native drag that would cancel this one.
      onDragStart={(event) => event.preventDefault()}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("shrink-0", isDragging && "relative z-10")}
    >
      {children}
    </div>
  );
}

/** One DndContext per section, so a drag cannot leave Pinned or enter it. */
function RailSection({
  projects,
  onReorder,
  children,
}: {
  readonly projects: ReadonlyArray<Project>;
  readonly onReorder: (activeKey: string, overKey: string) => void;
  readonly children: (project: Project) => ReactNode;
}) {
  // Mouse only: a finger scrolls the rail, and its long press opens the menu.
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 5 } }));
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over) onReorder(String(active.id), String(over.id));
  };
  if (projects.length === 0) return null;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <SortableContext
        items={projects.map((p) => p.projectKey)}
        strategy={verticalListSortingStrategy}
      >
        <div className="flex shrink-0 flex-col items-center gap-1">{projects.map(children)}</div>
      </SortableContext>
    </DndContext>
  );
}

const addProject = () => openCommandPalette({ open: "add-project" });
const showAllProjects = () => void persistClientSettingsPatch({ botRailHiddenProjectKeys: [] });
const resetRailOrder = () => void persistClientSettingsPatch({ botRailProjectOrder: [] });

function ManageRailMenu({
  projects,
  hiddenKeys,
  hasOrder,
}: {
  readonly projects: ReadonlyArray<Project>;
  readonly hiddenKeys: ReadonlyArray<string>;
  readonly hasOrder: boolean;
}) {
  const gt = useGT();
  const setHidden = useSetRailProjectHidden();
  const anyHidden = projects.some((p) => hiddenKeys.includes(p.projectKey));
  return (
    <Menu>
      <RailItem itemKey="manage" label={gt`Manage rail projects`} render={<MenuTrigger />}>
        <PlusIcon />
      </RailItem>
      <MenuPopup side="right" align="end" className="w-64">
        <MenuItem onClick={addProject}>
          <T>Add project…</T>
        </MenuItem>
        <MenuSeparator />
        {projects.length > 0 && (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Show on rail</T>
            </MenuGroupLabel>
            {projects.map(({ projectKey, displayName, group }) => (
              <MenuCheckboxItem
                key={projectKey}
                checked={!hiddenKeys.includes(projectKey)}
                onCheckedChange={(checked) => setHidden(projectKey, !checked)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <RailFavicon group={group} className="size-4" />
                  <span className="truncate">{displayName}</span>
                </span>
              </MenuCheckboxItem>
            ))}
          </MenuGroup>
        )}
        {anyHidden && (
          <MenuItem onClick={showAllProjects}>
            <T context="show every hidden project again">Show all</T>
          </MenuItem>
        )}
        {hasOrder && (
          <MenuItem onClick={resetRailOrder}>
            <T>Reset rail order</T>
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}

/** Memoized, since the layout around it renders with every thread switch and the bar shows none. */
export const JeonGuScopeRail = memo(function JeonGuScopeRail({
  reserveTrafficLights = false,
}: {
  readonly reserveTrafficLights?: boolean;
}) {
  const gt = useGT();
  const chosenProject = useChosenProject();
  const { groups, labels } = useRailProjects();
  const threadAttention = useProjectThreadAttention();
  const { showEveryThread, openProject } = useRailNavigation();
  const hiddenKeys = useClientSettings((s) => s.botRailHiddenProjectKeys);
  const order = useClientSettings((s) => s.botRailProjectOrder);
  const { openProjectMenu, projectMenuDialog } = useJeonGuProjectContextMenu();
  const railProjects = groups
    .filter((group) => !group.archived && !group.isScratch)
    .map((group): Project => ({
      projectKey: group.projectKey,
      displayName: labels.get(group.projectKey)?.text ?? group.displayName,
      pinned: group.pinned,
      group,
      ...sumAttention(group.memberProjectRefs, threadAttention),
    }));
  const { pinned, unpinned } = partitionRailProjects(railProjects, hiddenKeys, order);
  const everyProject = partitionRailProjects(railProjects, [], order);
  const reorder = (from: string, to: string) => {
    const current = getClientSettings().botRailProjectOrder;
    const next = reorderRailProjects(railProjects, current, from, to);
    if (next !== current) void persistClientSettingsPatch({ botRailProjectOrder: next });
  };
  const openRailMenu = async (event: MouseEvent) => {
    event.preventDefault();
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const api = readLocalApi();
    if (!api) return;
    const anyHidden = railProjects.some((p) => hiddenKeys.includes(p.projectKey));
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "add", label: gt`Add project…` },
          ...(anyHidden ? [{ id: "show-all", label: gt`Show hidden projects` }] : []),
          ...(order.length > 0 ? [{ id: "reset", label: gt`Reset rail order` }] : []),
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    if (clicked.value === "add") addProject();
    else if (clicked.value === "show-all") showAllProjects();
    else if (clicked.value === "reset") resetRailOrder();
  };
  const slot = (p: Project) => {
    const { projectKey, group } = p;
    return (
      <RailTileSlot
        key={projectKey}
        id={projectKey}
        onContextMenu={(event) => void openProjectMenu(event, group)}
      >
        <RailItem
          active={projectKey === chosenProject}
          itemKey={`project:${projectKey}`}
          label={pipLabel(gt, p.displayName, p)}
          onClick={() => openProject(group)}
        >
          <RailFavicon group={group} className="size-5" />
          <ScopePip active={p.active} needsYou={p.needsYou} />
        </RailItem>
      </RailTileSlot>
    );
  };
  return (
    <nav
      aria-label={gt`Workspace scope`}
      data-slot="jeongu-scope-rail"
      className={cn(
        "relative z-30 hidden h-full w-(--scope-rail-width) shrink-0 flex-col items-center border-r border-sidebar-border bg-sidebar surface-grain pb-2 [-webkit-app-region:no-drag] md:flex",
        "[--tile-radius:11px] [--tile-active-radius:9px]",
        reserveTrafficLights ? "pt-(--workspace-topbar-height)" : "pt-2",
      )}
    >
      <RailItem
        active={chosenProject === undefined}
        itemKey="code"
        label={gt`Every thread`}
        onClick={showEveryThread}
      >
        <Code2Icon />
      </RailItem>
      <div aria-hidden="true" className="my-1.5 h-px w-6 shrink-0 bg-sidebar-border" />
      <div
        onContextMenu={(event) => void openRailMenu(event)}
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-1 [scrollbar-width:none]"
      >
        <RailSection projects={pinned} onReorder={reorder}>
          {slot}
        </RailSection>
        {pinned.length > 0 && unpinned.length > 0 && (
          <div aria-hidden="true" className="my-0.5 h-px w-4 shrink-0 bg-sidebar-border" />
        )}
        <RailSection projects={unpinned} onReorder={reorder}>
          {slot}
        </RailSection>
      </div>
      <div className="mt-auto flex flex-col items-center gap-1 pt-2">
        <ManageRailMenu
          projects={[...everyProject.pinned, ...everyProject.unpinned]}
          hiddenKeys={hiddenKeys}
          hasOrder={order.length > 0}
        />
      </div>
      {projectMenuDialog}
    </nav>
  );
});
