import {
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { getClientSettings } from "../../hooks/useSettings";
import { buildPhysicalToLogicalProjectKeyMap } from "../../sidebarProjectGrouping";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentProjects } from "../../state/projects";
import { resolveNamedProject } from "./jeonguScopeRail.logic";

export const TOO_NARROW_FOR_BAR = "(max-width: 767px)";

/** The project the open address names, or undefined while every thread shows. */
export function readChosenProject(router: AnyRouter): string | undefined {
  const { pathname, search } = router.state.location;
  const named = resolveNamedProject(pathname, search);
  if (named === undefined || !getClientSettings().sidebarProjectBarEnabled) return undefined;
  return window.matchMedia(TOO_NARROW_FOR_BAR).matches ? undefined : named;
}

/** Chooses a project, or every thread for undefined, and keeps the open page. */
export const chooseProject = (router: AnyRouter, projectKey: string | undefined) =>
  void router.navigate({
    to: ".",
    search: (prev: Record<string, unknown>) => ({ ...prev, scope: projectKey }),
    hash: true,
    replace: true,
  });

export const readGrouping = (registry: AtomRegistry.AtomRegistry) => ({
  projects: registry.get(environmentProjects.projectsAtom),
  settings: selectProjectGroupingSettings(getClientSettings()),
  primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
});

/**
 * What the choice becomes once a thread or draft of `project` is open. None for work the bar does
 * not list: without a project, or in an archived one that is not already chosen. A project the
 * list does not have yet changes nothing.
 */
export function projectScopeOf(
  project: EnvironmentProject,
  chosen: string | undefined,
  grouping: Parameters<typeof buildPhysicalToLogicalProjectKeyMap>[0],
): string | undefined {
  if (project.isScratch) return undefined;
  const key = buildPhysicalToLogicalProjectKeyMap(grouping).get(derivePhysicalProjectKey(project));
  if (key === undefined || key === chosen) return chosen;
  return project.archivedAt == null ? key : undefined;
}
