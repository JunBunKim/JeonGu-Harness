import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, LayoutGridIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { environmentSummaries } from "../../state/presentation";
import { ProjectFavicon } from "../ProjectFavicon";
import ThreadSidebar from "../Sidebar";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { SidebarChromeFooter, SidebarChromeHeader } from "../sidebar/SidebarChrome";
import { SidebarTeams } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { SidebarHeader, useSidebar } from "../ui/sidebar";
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
import { useJeonGuProjectContextMenu } from "./useJeonGuProjectContextMenu";

const SECTION_LABEL =
  "px-2 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground";
const LENSES = [
  { lens: "room", title: msg("Team Room"), icon: "#" },
  {
    lens: "needs-you",
    title: msg({ context: "runs that wait for the user" })`Needs You`,
    icon: "!",
  },
  {
    lens: "board",
    title: msg({ context: "a board of the project's runs" })`Board`,
    icon: <LayoutGridIcon className="size-3.5" />,
  },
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
  const gt = useGT();
  const m = useMessages();
  const { projectKey } = project;
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  const { status, member, search } = checkout;
  const counted = member ? { ...project, memberProjects: [member] } : project;
  const { needsYou, active } = summarizeScopeRail([counted], counts).projects[0]!;
  const showCounts = status !== "disconnected";
  const current = useLocation({
    select: ({ pathname, search }) => {
      const scope = resolveActiveScope(pathname);
      return scope.kind === "project" &&
        scope.projectKey === projectKey &&
        !parseScopeSearchParam(search.bot)
        ? parseProjectBotLens(search.lens)
        : null;
    },
  });
  return (
    <nav aria-label={gt`Project views`} className="flex flex-col gap-0.5">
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
            {m(title)}
            {lens === "room" && (
              <span className="block text-2xs font-normal text-sidebar-muted-foreground">
                <T>1× router</T>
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
  place,
  checkout,
  children,
  close,
}: {
  readonly project: SidebarProjectSnapshot;
  readonly place: string | undefined;
  readonly checkout: ReturnType<typeof useActiveCheckout>;
  readonly children: ReactNode;
  readonly close: () => void;
}) {
  const { openProjectMenu, projectMenuDialog } = useJeonGuProjectContextMenu({ onNavigate: close });
  return (
    <SidebarHeader>
      <div
        className="px-1"
        onContextMenu={(event) => void openProjectMenu(event, project, checkout)}
      >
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
            render={
              <Link to="/bots/setup" search={{ project: project.projectKey, ...checkout.search }} />
            }
          >
            <T context="button that adds a bot">+ Bot</T>
          </Button>
        </div>
        <JeonGuProjectPlace place={place} />
      </div>
      {children}
      {projectMenuDialog}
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
  const gt = useGT();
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
          <T context="heading above a project's bots">Bots</T>
        </button>
      </h3>
      {checkout.member ? (
        <>
          <ul
            aria-label={gt({ context: "heading above a project's bots" })`Bots`}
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
            ? gt`Choose a computer to see its bots`
            : gt`This checkout is disconnected.`}
        </p>
      ) : null}
    </section>
  );
}

export function JeonGuProjectSidebar({ projectKey }: { readonly projectKey: string }) {
  const gt = useGT();
  const m = useMessages();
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
  const { member } = checkout;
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
            ? (H.computersNotice(computers, m) ??
              gt`This project is offline. Reconnect its computer to view or start threads.`)
            : (H.missingProjectNotice(computers, m) ?? gt`Project not found.`)}{" "}
          <Link to="/bots" onClick={close} className="text-sidebar-foreground underline">
            <T>Back to All Bots</T>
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
        newThreadTarget: member && scopeProjectRef(member.environmentId, member.id),
        headerSlot: (
          <ProjectHeader
            project={project}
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
            <h3 className={cn(SECTION_LABEL, "px-4")}>
              <T>Code Threads</T>
            </h3>
          </>
        ),
      }}
    />
  );
}
