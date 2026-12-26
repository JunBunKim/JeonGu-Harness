import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";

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
