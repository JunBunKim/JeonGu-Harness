import { useAtomValue } from "@effect/atom-react";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import { useEffect } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useAllEnvironmentProjectSnapshotsReady } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { ProjectFavicon } from "../ProjectFavicon";
import ThreadSidebar from "../Sidebar";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { SidebarHeader } from "../ui/sidebar";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { useRailProjects } from "./useRailProjects";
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

function ChosenProjectHeader({
  project,
  place,
}: {
  readonly project: SidebarProjectSnapshot;
  readonly place: string | undefined;
}) {
  const { openProjectMenu, projectMenuDialog } = useJeonGuProjectContextMenu();
  const live = project.memberProjects.filter((member) => member.archivedAt == null);
  const environmentIds = new Set(live.map((member) => member.environmentId));
  const offline = useAtomValue(allOfflineAtom(JSON.stringify([...environmentIds].toSorted())));
  return (
    <SidebarHeader>
      <div className="px-1" onContextMenu={(event) => void openProjectMenu(event, project)}>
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
        </div>
        <JeonGuProjectPlace place={place} />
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
 * and widen the user's own filter. Key it by project, so nothing local outlives the choice.
 */
export function JeonGuProjectThreads({
  projectKey,
  routeReveal,
}: {
  readonly projectKey: string;
  readonly routeReveal: SidebarRouteReveal;
}) {
  const gt = useGT();
  const { groups, labels } = useRailProjects();
  const project = groups.find((g) => !g.archived && !g.isScratch && g.projectKey === projectKey);
  const loaded = useAllEnvironmentProjectSnapshotsReady();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the selection store outlives the list, and clicks, history and links all change the project, so arriving and leaving drop what was selected elsewhere
  useEffect(() => {
    const { clearSelection } = useThreadSelectionStore.getState();
    clearSelection();
    return clearSelection;
  }, []);
  return (
    <ThreadSidebar
      routeReveal={routeReveal}
      embeddedProjectScope={{
        projectKey,
        headerSlot: project ? (
          <ChosenProjectHeader project={project} place={labels.get(projectKey)?.place} />
        ) : loaded ? (
          <p role="status" className="px-3 py-2 text-xs text-sidebar-muted-foreground">
            {gt`Project not found.`}
          </p>
        ) : null,
      }}
    />
  );
}
