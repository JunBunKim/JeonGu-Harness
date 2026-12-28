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
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { projectTileMonogram } from "@t3tools/client-runtime/bot-team";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchRecency } from "@t3tools/client-runtime/state/thread-search";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { Link, useMatch, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BotIcon, Code2Icon, PlusIcon } from "lucide-react";
import {
  cloneElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from "react";
import { openCommandPalette } from "../../commandPaletteBus";
import { useComposerDraftStore } from "../../composerDraftStore";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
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
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { readWithOlderSettled } from "../../state/olderSettledShelf";
import { useProjectThreadAttention } from "../../state/projectThreadAttention";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { openableThreadKeys, recentThreadList } from "../recentThreads/recentThreadVisits.logic";
import { readThreadVisits } from "../recentThreads/recentThreadVisitsStore";
import { resolveScopedNewThreadProjectRef } from "../Sidebar.logic";
import { useProjectTeam } from "../team/useProjectTeams";
import { Button } from "../ui/button";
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
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import {
  type Attention,
  botRulesApply,
  partitionRailProjects,
  reorderRailProjects,
  scopeAccent,
  sumAttention,
  summarizeScopeRail,
} from "./jeonguScopeRail.logic";
import { chooseProject, readChosenProject } from "./projectScope";
import { useActiveCheckout } from "./useActiveCheckout";
import { useBotProjects } from "./useBotProjects";
import { useBotsAvailability } from "./useBotsEnabled";
import {
  useJeonGuProjectContextMenu,
  useSetBotRailProjectHidden,
} from "./useJeonGuProjectContextMenu";
import { useActiveScope, useBotsShown } from "./useProjectScope";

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

/** With `bots` false no computer is asked for its bot counts. */
export function useScopeSummary(bots = true) {
  const { groups, labels } = useBotProjects();
  const workflowEnvironmentIds = useWorkflowEnvironmentIds();
  const envKey = JSON.stringify(bots ? workflowEnvironmentIds.toSorted() : []);
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  return { groups, labels, ...summarizeScopeRail(groups, counts, labels) };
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
  /** The thread used last among those `includes` accepts, also before this window opened one. */
  const readLastThread = (includes: (thread: EnvironmentThreadShell) => boolean = () => true) => {
    const { visibleThreadShellsAtom, liveNavigationThreadShellsAtom } = environmentThreadShells;
    const [key] = recentThreadList(
      readThreadVisits(),
      openableThreadKeys(registry.get(visibleThreadShellsAtom).filter(includes)),
      () =>
        registry.get(liveNavigationThreadShellsAtom).flatMap((thread) =>
          includes(thread)
            ? {
                key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                recentUse: threadRecentUse(threadSearchRecency(thread)),
              }
            : [],
        ),
    ).keys;
    return key === undefined ? null : parseScopedThreadKey(key);
  };
  const openThread = (ref: ScopedThreadRef, scope: string | undefined) =>
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      search: { scope },
    });
  const showEveryThread = () => {
    startRailClick();
    if (readTarget() !== null) {
      if (readChosenProject(router) !== undefined) chooseProject(router, undefined);
      return;
    }
    const last = readLastThread();
    if (last) openThread(last, undefined);
    else void router.navigate({ to: "/" });
  };
  const openProject = async (group: SidebarProjectSnapshot) => {
    const isLatestClick = startRailClick();
    const isInGroup = (environmentId: string, projectId: string) =>
      group.memberProjectRefs.some(
        (ref) => ref.environmentId === environmentId && ref.projectId === projectId,
      );
    const target = readTarget();
    const open =
      target?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(target.draftId)
        : target && readThreadShell(target.threadRef);
    if (open && isInGroup(open.environmentId, open.projectId)) {
      chooseProject(router, group.projectKey);
      return;
    }
    const readLast = () =>
      readLastThread((thread) => isInGroup(thread.environmentId, thread.projectId));
    let last = readLast();
    if (last === null) {
      // The app replaces entries itself; any other history action is the user moving on, which wins.
      let movedOn = false;
      const stopWatchingHistory = router.history.subscribe(({ action }) => {
        if (action.type !== "REPLACE") movedOn = true;
      });
      last = await readWithOlderSettled(group.memberProjectRefs, readLast);
      stopWatchingHistory();
      if (movedOn || !isLatestClick()) return;
    }
    if (last) {
      openThread(last, group.projectKey);
      return;
    }
    const first = resolveScopedNewThreadProjectRef({
      shiftKey: false,
      scopedProjectGroups: [group],
      viewed: null,
    });
    if (first) void newThread(readNewThreadProjectRef(first), { choose: true });
  };
  return { showEveryThread, openProject };
}

function RailItem({
  active,
  itemKey,
  label,
  render,
  onClick,
  expanded,
  children,
}: {
  readonly active: boolean;
  readonly itemKey: string;
  readonly label: string;
  readonly render?: ReactElement<Record<string, unknown>> | undefined;
  readonly onClick?: (() => void) | undefined;
  readonly expanded?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const btn = cloneElement(render ?? <button type="button" onClick={onClick} />, {
    "aria-current": active ? "page" : undefined,
    "aria-label": label,
    "data-active": active ? "true" : "false",
    "data-scope-rail-item": itemKey,
    className: cn(
      "relative grid shrink-0 cursor-pointer place-items-center text-xs font-semibold [&>svg]:size-4",
      expanded
        ? "h-5 w-[26px] rounded-md hover:bg-secondary"
        : "size-[34px] rounded-(--tile-radius) border border-sidebar-border bg-secondary/70 hover:rounded-(--tile-active-radius) hover:border-ring",
      active &&
        !expanded &&
        "rounded-(--tile-active-radius) border-primary bg-accent text-accent-foreground",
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

type Project = ReturnType<typeof summarizeScopeRail>["projects"][number] & {
  readonly group: SidebarProjectSnapshot;
  readonly pinned: boolean;
};
type Member = NonNullable<ReturnType<typeof useActiveCheckout>["member"]>;

function RailFavicon({ group, className }: { group: SidebarProjectSnapshot; className: string }) {
  return (
    <ProjectFavicon
      project={group}
      fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
      className={className}
    />
  );
}

function ProjectTile({
  project: p,
  active,
  header,
  expanded,
  onOpen,
}: {
  readonly project: Project;
  readonly active: boolean;
  /** Replaces the plain button, for a tile that does something else than open its threads. */
  readonly header?: ReactElement<Record<string, unknown>> | undefined;
  readonly expanded?: boolean;
  readonly onOpen?: () => void;
}) {
  const gt = useGT();
  return (
    <RailItem
      active={active}
      itemKey={`project:${p.projectKey}`}
      label={pipLabel(gt, p.displayName, p)}
      expanded={expanded}
      render={header}
      onClick={onOpen}
    >
      <RailFavicon group={p.group} className="size-5" />
      <ScopePip active={p.active} needsYou={p.needsYou} />
    </RailItem>
  );
}

function ActiveProject({ project, member }: { project: Project; member: Member }) {
  const match = useMatch({ from: "/_chat/bots/$projectKey", shouldThrow: false });
  const place = { environmentId: member.environmentId, cwd: member.workspaceRoot };
  const [expanded, setExpanded] = useState(false);
  const bots = useProjectTeam(place).filter((m) => m.kind === "bot");
  const canToggle = Boolean(match && !match.search.bot && !match.search.lens && bots.length > 0);
  const open = expanded && bots.length > 0;
  const search = { env: place.environmentId, root: place.cwd };
  const params = { projectKey: project.projectKey };
  const action = canToggle ? (
    <button type="button" aria-expanded={open} onClick={() => setExpanded(!expanded)} />
  ) : (
    <Link to="/bots/$projectKey" params={params} search={search} />
  );
  const header = <ProjectTile project={project} active header={action} expanded={open} />;
  if (!open) return header;
  return (
    <div className="flex flex-col items-center gap-1 rounded-(--tile-radius) border border-sidebar-border bg-muted/60 p-0.75">
      {header}
      {bots.slice(0, 4).map(({ bot }) => (
        <SharedTooltipTrigger
          key={bot.id}
          label={bot.name}
          side="right"
          render={
            <Link
              to="/bots/$projectKey"
              params={params}
              search={{ bot: bot.id, ...search }}
              aria-label={bot.name}
              className={cn(
                "grid size-[26px] place-items-center rounded-md text-2xs font-bold hover:ring-1 hover:ring-ring aria-[current=page]:ring-1 aria-[current=page]:ring-primary",
                scopeAccent(bot.id),
              )}
            />
          }
        >
          {projectTileMonogram(bot.name)}
        </SharedTooltipTrigger>
      ))}
    </div>
  );
}

// Releasing a short drag still clicks the tile's link. dnd-kit only stops the click's propagation,
// so without this the browser reloads the page at the href.
function swallowDragClick() {
  const swallow = (event: globalThis.MouseEvent) => {
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
    stop();
  };
  const stop = () => {
    window.removeEventListener("click", swallow, true);
    window.removeEventListener("pointerdown", stop, true);
  };
  window.addEventListener("click", swallow, true);
  window.addEventListener("pointerdown", stop, true);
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
      // Links and images start a native drag that would cancel this one.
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
      onDragStart={swallowDragClick}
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
  active,
  bots,
  projects,
  hiddenKeys,
  hasOrder,
}: {
  readonly active: boolean;
  readonly bots: boolean;
  readonly projects: ReadonlyArray<Project>;
  readonly hiddenKeys: ReadonlyArray<string>;
  readonly hasOrder: boolean;
}) {
  const gt = useGT();
  const setHidden = useSetBotRailProjectHidden();
  const anyHidden = projects.some((p) => hiddenKeys.includes(p.projectKey));
  return (
    <Menu>
      <RailItem
        active={active}
        itemKey="manage"
        label={gt`Manage rail projects`}
        render={<MenuTrigger />}
      >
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
        {bots && (
          <>
            {projects.length > 0 && <MenuSeparator />}
            <MenuItem render={<Link to="/bots/setup" />}>
              <T context="the assistant that builds a bot team with you">Setup Architect</T>
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

export function JeonGuScopeRail({
  reserveTrafficLights = false,
}: {
  readonly reserveTrafficLights?: boolean;
}) {
  const gt = useGT();
  const activeScope = useActiveScope();
  const bots = useBotsShown();
  const { allAttention, projects, groups } = useScopeSummary(bots);
  const threadAttention = useProjectThreadAttention();
  const { showEveryThread, openProject } = useRailNavigation();
  const activeKey = activeScope.kind === "project" ? activeScope.projectKey : null;
  // The open project's menu stays on its checkout also while Bots are away and show nothing.
  const keepsCheckout = botRulesApply(useBotsAvailability()) || bots;
  const activeCheckout = useActiveCheckout(
    keepsCheckout ? groups.find((g) => g.projectKey === activeKey) : undefined,
  );
  const checkout = keepsCheckout ? activeCheckout : undefined;
  const hiddenKeys = useClientSettings((s) => s.botRailHiddenProjectKeys);
  const order = useClientSettings((s) => s.botRailProjectOrder);
  const { openProjectMenu, projectMenuDialog } = useJeonGuProjectContextMenu();
  const groupByKey = new Map(groups.map((g) => [g.projectKey, g]));
  const railProjects = projects.flatMap((p): Project[] => {
    const group = groupByKey.get(p.projectKey);
    if (!group) return [];
    const threads = sumAttention(group.memberProjectRefs, threadAttention);
    const needsYou = p.needsYou + threads.needsYou;
    return [{ ...p, needsYou, active: p.active + threads.active, group, pinned: group.pinned }];
  });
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
    const { projectKey } = p;
    const active = projectKey === activeKey;
    const botPage = active && bots ? checkout : undefined;
    return (
      <RailTileSlot
        key={projectKey}
        id={projectKey}
        onContextMenu={(event) =>
          void openProjectMenu(event, p.group, active ? checkout : undefined)
        }
      >
        {botPage?.member ? (
          <ActiveProject project={p} member={botPage.member} />
        ) : (
          <ProjectTile
            project={p}
            active={active}
            onOpen={() => void openProject(p.group)}
            header={
              botPage && (
                <Link to="/bots/$projectKey" params={{ projectKey }} search={botPage.search} />
              )
            }
          />
        )}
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
      <div className="flex flex-col items-center gap-1">
        <RailItem
          active={activeScope.kind === "code"}
          itemKey="code"
          label={bots ? gt`Classic All-Code` : gt`Every thread`}
          onClick={showEveryThread}
        >
          <Code2Icon />
        </RailItem>
        {bots && (
          <RailItem
            active={activeScope.kind === "all"}
            itemKey="all"
            label={pipLabel(gt, gt`All bot workspaces`, allAttention)}
            render={<Link to="/bots" activeOptions={{ exact: true }} />}
          >
            <span className="text-2xs font-semibold leading-none">
              <T context="short tile for every bot workspace">All</T>
            </span>
            <ScopePip {...allAttention} />
          </RailItem>
        )}
      </div>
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
          active={activeScope.kind === "setup"}
          bots={bots}
          projects={[...everyProject.pinned, ...everyProject.unpinned]}
          hiddenKeys={hiddenKeys}
          hasOrder={order.length > 0}
        />
      </div>
      {projectMenuDialog}
    </nav>
  );
}

export function JeonGuNarrowScopeSwitcher() {
  const gt = useGT();
  const activeScope = useActiveScope();
  const { allAttention } = useScopeSummary(useBotsShown());
  const { showEveryThread } = useRailNavigation();
  const inBots =
    activeScope.kind === "all" || activeScope.kind === "project" || activeScope.kind === "setup";
  return (
    <Button
      aria-label={
        inBots
          ? gt`Switch to Classic All-Code`
          : pipLabel(gt, gt`Open bot workspaces`, allAttention)
      }
      className="pointer-events-auto relative w-20 shrink-0 wco:max-[30rem]:w-8 [-webkit-app-region:no-drag] in-[[aria-hidden=true]]:invisible md:hidden"
      data-scope-switcher-target={inBots ? "code" : "bots"}
      data-slot="jeongu-narrow-scope-switcher"
      onClick={inBots ? showEveryThread : undefined}
      render={inBots ? undefined : <Link to="/bots" />}
      size="sm-pill"
      variant={inBots ? "secondary" : "outline"}
    >
      {inBots ? <Code2Icon className="size-3.5" /> : <BotIcon className="size-3.5" />}
      <span className="wco:max-[30rem]:sr-only">
        {inBots
          ? gt({ context: "button to the code threads view" })`Code`
          : gt({ context: "button to the bot workspaces" })`Bots`}
      </span>
      {inBots ? null : <ScopePip {...allAttention} />}
    </Button>
  );
}
