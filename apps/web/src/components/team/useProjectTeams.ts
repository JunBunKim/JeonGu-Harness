import {
  projectTeamAtom,
  type TeamFiles,
  type TeamMember,
  type TeamPlace,
} from "@t3tools/client-runtime/state/bot-team";
import { useGT } from "gt-react";

import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";

export const LIVE_TEAM_FILES: TeamFiles = {
  registry: appAtomRegistry,
  readFile: projectEnvironment.readFile,
  listEntries: projectEnvironment.listEntries,
};

/** How often an open sidebar reads the team folders again, besides on window focus. */
const TEAM_REFRESH_MS = 15_000;

/** The project's team query with loading, error, and manual refresh controls. */
export function useProjectTeamQuery(place: TeamPlace, files: TeamFiles = LIVE_TEAM_FILES) {
  const gt = useGT();
  const query = useEnvironmentQuery(projectTeamAtom(files, place));
  const key = `team:${place.environmentId}\n${place.cwd}`;
  useLiveRefresh(() => query.refresh(), { key, intervalMs: TEAM_REFRESH_MS });
  return {
    members: query.data ?? [],
    /** Only until the first answer, so a refresh never hides what it found. */
    isPending: query.isPending && query.data === null,
    error: query.error && gt`Could not read this project’s bot team. ${{ reason: query.error }}`,
    refresh: query.refresh,
  };
}

/** The project's team, read again every 15 seconds while the window is in use and on focus. */
export function useProjectTeam(
  place: TeamPlace,
  files: TeamFiles = LIVE_TEAM_FILES,
): ReadonlyArray<TeamMember> {
  return useProjectTeamQuery(place, files).members;
}
