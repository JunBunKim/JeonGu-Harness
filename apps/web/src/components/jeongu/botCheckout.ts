import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { parseScopeSearchParam } from "./jeonguScopeRail.logic";
import { botsAvailabilityAtom } from "./useBotsEnabled";

/**
 * The project `ref` names, if its own computer can run it now. Null never means "use another
 * computer": the caller stays on the checkout's page or refuses. With `openedRoot`, the project
 * must also still be in the folder it had when the user was offered the action.
 */
export function readUsableCheckout(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, projectId }: ScopedProjectRef,
  openedRoot?: string,
): EnvironmentProject | null {
  if (!registry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId)) {
    return null;
  }
  const project = registry
    .get(environmentProjects.projectsAtom)
    .find((p) => p.environmentId === environmentId && p.id === projectId);
  if (!project || project.archivedAt != null || project.isScratch) return null;
  const moved =
    openedRoot !== undefined &&
    normalizeProjectPathForComparison(project.workspaceRoot) !==
      normalizeProjectPathForComparison(openedRoot);
  return moved ? null : project;
}

/**
 * The Bot project the open address names in `?scope=`. It holds while the last computer with bots
 * on is away, as the app shell does, so nothing the user starts then lands outside the project.
 */
export function readAddressBotScope(router: AnyRouter): string | undefined {
  const search = router.state.location.search as Record<string, unknown> | undefined;
  const scope = parseScopeSearchParam(search?.scope);
  if (scope === undefined || appAtomRegistry.get(botsAvailabilityAtom) === "off") return undefined;
  return scope;
}
