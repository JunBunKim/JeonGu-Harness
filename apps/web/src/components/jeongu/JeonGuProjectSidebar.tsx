// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, LayoutGridIcon } from "lucide-react";
import { lazy, Suspense, useState, type MouseEvent, type ReactNode } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjectGroupUpdate, useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { readProject } from "../../state/entities";
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { environmentSummaries } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import ThreadSidebar from "../Sidebar";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { SidebarChromeFooter, SidebarChromeHeader } from "../sidebar/SidebarChrome";
import { SidebarTeams } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { SidebarHeader, useSidebar } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import * as H from "./jeonguBotsHome.logic";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import {
  parseScopeSearchParam,
  resolveActiveScope,
  summarizeScopeRail,
  type ScopeRailProjectSource,
} from "./jeonguScopeRail.logic";
import { parseProjectBotLens } from "./jeonguTeamRoom.logic";
import { useActiveCheckout } from "./useActiveCheckout";
import { useBotProjects } from "./useBotProjects";
import { useBotComputers } from "./useBotsEnabled";

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const SECTION_LABEL =
  "px-2 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground";
const LENSES = [
  { lens: "room", title: "Team Room", icon: "#" },
  { lens: "needs-you", title: "Needs You", icon: "!" },
  { lens: "board", title: "Board", icon: <LayoutGridIcon className="size-3.5" /> },
] as const;

function ProjectLenses({
  project,
  checkout,
  envKey,
  close,
}: {
  readonly project: ScopeRailProjectSource;
  readonly checkout: ReturnType<typeof useActiveCheckout>;
  readonly envKey: string;
  readonly close: () => void;
}) {
  const { projectKey } = project;
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  const { status, member, search } = checkout;
  const counted = member ? { ...project, memberProjects: [member] } : project;
  const { needsYou, active } = summarizeScopeRail([counted], counts).projects[0]!;
  const showCounts = status !== "disconnected";
  const current = useLocation({
    select: ({ pathname, search }) => {
      const scope = resolveActiveScope(pathname, new Set());
      return scope.kind === "project" &&
        scope.projectKey === projectKey &&
        !parseScopeSearchParam(search.bot)
        ? parseProjectBotLens(search.lens)
        : null;
    },
  });
  return (
    <nav aria-label="Project views" className="flex flex-col gap-0.5">
      {LENSES.map(({ lens, title, icon }) => (
        <Link
          key={lens}
          to="/bots/$projectKey"
          params={{ projectKey }}
          search={lens === "room" ? search : { ...search, lens }}
          onClick={close}
          activeOptions={{ exact: true }}
          aria-current={current === lens ? "page" : undefined}
          className={cn(
            "flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground",
            current === lens
              ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border"
              : "hover:bg-sidebar-row-hover",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "grid size-5 shrink-0 place-items-center rounded-md font-bold",
              lens === "room"
                ? "bg-primary text-primary-foreground"
                : "border border-sidebar-border bg-secondary",
            )}
          >
            {icon}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {title}
            {lens === "room" && (
              <span className="block text-2xs font-normal text-sidebar-muted-foreground">
                1× router
              </span>
            )}
          </span>
          {showCounts && lens === "room" && (needsYou > 0 || active > 0) && (
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                needsYou > 0 ? "bg-warning" : "bg-success",
              )}
            />
          )}
          {showCounts && lens === "needs-you" && (
            <span
              className={cn(
                "rounded-full px-1.5 text-2xs font-semibold tabular-nums",
                needsYou > 0
                  ? "bg-warning/16 text-warning-foreground"
                  : "bg-secondary text-sidebar-muted-foreground",
              )}
            >
              {needsYou}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}

/** The project's name, its menu and its views. */
function ProjectHeader({
  project,
  target,
  place,
  checkout,
  children,
  close,
}: {
  readonly project: SidebarProjectSnapshot;
  /** The open checkout, while its computer is connected. */
  readonly target: SidebarProjectGroupMember | null;
  readonly place: string | undefined;
  readonly checkout: ReturnType<typeof useActiveCheckout>;
  readonly children: ReactNode;
  readonly close: () => void;
}) {
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const { projectKey } = project;
  const { copyToClipboard } = useCopyToClipboard<void>({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error.message,
        }),
      ),
  });
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const { updateProjectGroup } = useProjectGroupUpdate();
  const editable = useEnvironmentsWithScope(project.memberProjects, AuthOrchestrationOperateScope);
  const canEditIcon = project.memberProjects.every((m) => editable.has(m.environmentId));
  const [pickingIcon, setPickingIcon] = useState(false);
  const openMenu = async (event: MouseEvent) => {
    event.preventDefault();
    const clicked = await readLocalApi()
      ?.contextMenu.show(
        [
          { id: "new-thread", label: "New thread", disabled: target === null },
          { id: "copy-path", label: "Copy path", disabled: target === null },
          ...(canPinProjectGroup(project)
            ? [
                project.pinned
                  ? { id: "pin", label: "Unpin project", icon: "pin-off" }
                  : { id: "pin", label: "Pin project", icon: "pin" },
              ]
            : []),
          ...(canEditIcon ? [{ id: "icon", label: "Change icon…" }] : []),
          { id: "settings", label: "Project settings", icon: "settings" },
        ],
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .catch(() => null);
    const liveCheckout = () => {
      if (!target) return null;
      const connected = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
      if (!connected.includes(target.environmentId)) return null;
      const current = readProject(scopeProjectRef(target.environmentId, target.id));
      return current && current.archivedAt == null && !current.isScratch ? current : null;
    };
    switch (clicked) {
      case "new-thread": {
        const current = liveCheckout();
        if (!current) return;
        close();
        void newThread(scopeProjectRef(current.environmentId, current.id), {
          scope: projectKey,
        });
        return;
      }
      case "copy-path": {
        const current = liveCheckout();
        if (!current) return;
        copyToClipboard(current.workspaceRoot);
        return;
      }
      case "pin":
        toggleProjectGroupPin(project);
        return;
      case "icon":
        setPickingIcon(true);
        return;
      case "settings":
        close();
        void navigate({ to: "/projects/$projectKey", params: { projectKey } });
    }
  };
  return (
    <SidebarHeader>
      <div className="px-1" onContextMenu={(event) => void openMenu(event)}>
        <div className="flex items-center gap-2">
          <ProjectFavicon
            project={project}
            fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
            className="size-4 shrink-0"
          />
          <span
            className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground"
            dir="auto"
          >
            {project.displayName}
          </span>
          <Button
            size="xs"
            variant="ghost"
            onClick={close}
            render={<Link to="/bots/setup" search={{ project: projectKey, ...checkout.search }} />}
          >
            + Bot
          </Button>
        </div>
        <JeonGuProjectPlace place={place} />
      </div>
      {children}
      {pickingIcon && canEditIcon ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={project.projectIcon ?? null}
            projectName={project.title}
            open
            onOpenChange={setPickingIcon}
            onSelect={(projectIcon) =>
              void updateProjectGroup(
                project.memberProjects,
                { faviconPath: null, projectIcon },
                "Failed to update project icon",
              )
            }
          />
        </Suspense>
      ) : null}
    </SidebarHeader>
  );
}

function ProjectBots({
  projectKey,
  checkout,
  envIds,
  close,
}: {
  readonly projectKey: string;
  readonly checkout: ReturnType<typeof useActiveCheckout>;
  readonly envIds: ReturnType<typeof useWorkflowEnvironmentIds>;
  readonly close: () => void;
}) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(true);
  return (
    <section className="group/bots flex flex-wrap items-center gap-1 px-2 pb-2 [counter-reset:bots]">
      <h3>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className={cn(
            SECTION_LABEL,
            "group flex cursor-pointer items-center gap-1 rounded-md py-1 pr-0 hover:text-sidebar-foreground",
          )}
        >
          <ChevronRightIcon className="size-3.5 group-aria-expanded:rotate-90" />
          Bots
        </button>
      </h3>
      {checkout.member ? (
        <>
          <ul
            aria-label="Bots"
            className={cn(
              "order-last flex w-full flex-col gap-0.5 [&>[data-team-bot]]:[counter-increment:bots]",
              // Closed rows stay laid out, because the count beside the label counts them.
              expanded ? "max-h-[35vh] overflow-y-auto" : "invisible h-0 overflow-hidden",
            )}
          >
            <SidebarTeams
              projectKey={projectKey}
              project={checkout.member}
              workflowEnvironmentIds={envIds}
              onNavigate={close}
              hideSectionHeader
              onOpenPendingRun={(env, run, root) => {
                close();
                void navigate({
                  to: "/bots/$projectKey",
                  params: { projectKey },
                  search: { lens: "needs-you", run, env, root },
                });
              }}
            />
          </ul>
          <span
            aria-hidden
            className="text-2xs font-semibold tabular-nums text-sidebar-muted-foreground group-has-data-team-unknown/bots:hidden"
          >
            (<span className="before:content-[counter(bots)]" />)
          </span>
        </>
      ) : expanded ? (
        <p className="w-full px-2 text-xs text-sidebar-muted-foreground">
          {checkout.status === "choose"
            ? "Choose a computer to see its bots"
            : "This checkout is disconnected."}
        </p>
      ) : null}
    </section>
  );
}

export function JeonGuProjectSidebar({ projectKey }: { readonly projectKey: string }) {
  const envIds = useWorkflowEnvironmentIds();
  const { isMobile, setOpenMobile } = useSidebar();
  const { groups, labels } = useBotProjects();
  const project = groups.find((g) => !g.archived && !g.isScratch && g.projectKey === projectKey);
  const checkout = useActiveCheckout(project);
  const computers = useBotComputers();
  const connectedIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  // A computer that is away keeps its projects cached, so a listed project may not be reachable.
  const reachable = project?.memberProjects.some(
    (m) => !m.archivedAt && !m.isScratch && connectedIds.includes(m.environmentId),
  );
  const target =
    checkout.member && connectedIds.includes(checkout.member.environmentId)
      ? checkout.member
      : null;
  const [routeReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  const close = () => isMobile && setOpenMobile(false);
  if (!project || !reachable)
    return (
      <>
        <SidebarChromeHeader isElectron={isElectron} />
        <div className="flex-1 p-3 text-xs text-sidebar-muted-foreground">
          {project
            ? (H.computersNotice(computers) ??
              "This project is offline. Reconnect its computer to view or start threads.")
            : (H.missingProjectNotice(computers) ?? "Project not found.")}{" "}
          <Link to="/bots" onClick={close} className="text-sidebar-foreground underline">
            Back to All Bots
          </Link>
        </div>
        <SidebarChromeFooter isElectron={isElectron} />
      </>
    );
  return (
    <ThreadSidebar
      key={projectKey}
      routeReveal={routeReveal}
      embeddedProjectScope={{
        projectKey,
        newThreadTarget: target ? scopeProjectRef(target.environmentId, target.id) : null,
        headerSlot: (
          <ProjectHeader
            project={project}
            target={target}
            place={labels.get(projectKey)?.place}
            checkout={checkout}
            close={close}
          >
            <ProjectLenses
              project={project}
              checkout={checkout}
              envKey={JSON.stringify(envIds.toSorted())}
              close={close}
            />
          </ProjectHeader>
        ),
        beforeThreadsSlot: (
          <>
            <ProjectBots
              projectKey={projectKey}
              checkout={checkout}
              envIds={envIds}
              close={close}
            />
            <h3 className={cn(SECTION_LABEL, "px-4")}>Code Threads</h3>
          </>
        ),
      }}
    />
  );
}
