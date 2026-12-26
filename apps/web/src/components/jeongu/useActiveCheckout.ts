import { useMatch, useParams } from "@tanstack/react-router";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useThreadWorkspace } from "../../state/entities";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { resolveActiveCheckout } from "./jeonguSpecialistView.logic";

/** The checkout of `project` that the open Bot page or code thread is on. */
export function useActiveCheckout(project: SidebarProjectSnapshot | undefined) {
  const page = useMatch({
    from: "/_chat/bots/$projectKey",
    shouldThrow: false,
    select: ({ params, search }) =>
      params.projectKey === project?.projectKey ? search : undefined,
  });
  const ref = resolveThreadRouteRef(useParams({ strict: false }));
  const projectId = useThreadWorkspace(ref)?.projectId ?? null;
  return resolveActiveCheckout(
    project?.memberProjects ?? [],
    page,
    ref && { environmentId: ref.environmentId, projectId },
  );
}
