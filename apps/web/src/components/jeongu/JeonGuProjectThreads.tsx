import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useAllEnvironmentProjectSnapshotsReady } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { ProjectFavicon } from "../ProjectFavicon";
import ThreadSidebar from "../Sidebar";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { SidebarHeader } from "../ui/sidebar";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { botRulesApply } from "./jeonguScopeRail.logic";
import { useActiveCheckout } from "./useActiveCheckout";
import { useBotProjects } from "./useBotProjects";
import { useBotsAvailability } from "./useBotsEnabled";
import { useJeonGuProjectContextMenu } from "./useJeonGuProjectContextMenu";

// Keyed by a JSON array of environment ids. A computer that is off keeps `reconnecting`, while
// `connecting` is only the first attempt after the app starts.
const allOfflineAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>).every((id) => {
      const phase = get(environmentPresentations.connectionPhaseAtom(id));
      return phase !== undefined && phase !== "connected" && phase !== "connecting";
    }),
  ),
);

/** A project's icon and name above its threads, with what tells it from others of that name. */
export function ProjectHeading({
  project,
  place,
  children,
}: {
  readonly project: SidebarProjectSnapshot;
  readonly place: string | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <>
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
        {children}
      </div>
      <JeonGuProjectPlace place={place} />
    </>
  );
}

function ChosenProjectHeader({
  project,
  place,
  checkout,
}: {
  readonly project: SidebarProjectSnapshot;
  readonly place: string | undefined;
  readonly checkout: ReturnType<typeof useActiveCheckout> | undefined;
}) {
  const { openProjectMenu, projectMenuDialog } = useJeonGuProjectContextMenu();
  const live = project.memberProjects.filter((member) => member.archivedAt == null);
  const environmentIds = new Set(live.map((member) => member.environmentId));
  const offline = useAtomValue(allOfflineAtom(JSON.stringify([...environmentIds].toSorted())));
  return (
    <SidebarHeader>
      <div
        className="px-1"
        onContextMenu={(event) => void openProjectMenu(event, project, checkout)}
      >
        <ProjectHeading project={project} place={place} />
        {offline && (
          <p role="status" className="pt-1 text-xs text-sidebar-muted-foreground">
            <T>This project’s computer is offline.</T>
          </p>
        )}
      </div>
      {projectMenuDialog}
    </SidebarHeader>
  );
}

/**
 * The ordinary sidebar for the one project chosen on the bar. It shares `routeReveal` with the
 * sidebar of every thread, so going back there does not take the open thread for a newly opened one
 * and widen the user's own filter.
 */
export function JeonGuProjectThreads({
  projectKey,
  routeReveal,
}: {
  readonly projectKey: string;
  readonly routeReveal: SidebarRouteReveal;
}) {
  const gt = useGT();
  const { groups, labels } = useBotProjects();
  const project = groups.find((g) => !g.archived && !g.isScratch && g.projectKey === projectKey);
  const loaded = useAllEnvironmentProjectSnapshotsReady();
  const activeCheckout = useActiveCheckout(project);
  // While Bots are away, a thread still stays on its checkout.
  const checkout = botRulesApply(useBotsAvailability()) ? activeCheckout : undefined;
  const member = checkout?.member;
  return (
    <ThreadSidebar
      key={projectKey}
      routeReveal={routeReveal}
      embeddedProjectScope={{
        projectKey,
        newThreadTarget: member ? scopeProjectRef(member.environmentId, member.id) : member,
        headerSlot: project ? (
          <ChosenProjectHeader
            project={project}
            place={labels.get(projectKey)?.place}
            checkout={checkout}
          />
        ) : loaded ? (
          <p role="status" className="px-3 py-2 text-xs text-sidebar-muted-foreground">
            {gt`Project not found.`}
          </p>
        ) : null,
      }}
    />
  );
}
