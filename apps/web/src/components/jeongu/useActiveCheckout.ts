import { useMatch, useParams } from "@tanstack/react-router";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useProjects, useThreadWorkspace } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../../threadRoutes";
import { resolveActiveCheckout } from "./jeonguSpecialistView.logic";

/** The checkout of `project` that the open Bot page, code thread or draft is on. */
export function useActiveCheckout(project: SidebarProjectSnapshot | undefined) {
  const page = useMatch({
    from: "/_chat/bots/$projectKey",
    shouldThrow: false,
    select: ({ params, search }) =>
      params.projectKey === project?.projectKey ? search : undefined,
  });
  const target = resolveThreadRouteTarget(useParams({ strict: false }));
  const draftId = target?.kind === "draft" ? target.draftId : null;
  const draft = useComposerDraftStore((store) => draftId && store.getDraftSession(draftId));
  const redirect = useComposerDraftStore(
    (store) => draftId && store.getPromotedDraftRedirect(draftId),
  );
  const ref = resolveActiveThreadRouteRef(target, null, redirect);
  const projectId = useThreadWorkspace(ref)?.projectId ?? null;
  const connectedIds = useConnectedEnvironmentIds();
  const projects = useProjects();
  const thread = draft ?? (ref && { environmentId: ref.environmentId, projectId });
  if (target && !thread) return { status: "disconnected" as const, member: null, search: {} };
  const group = project && { members: project.memberProjects, refs: project.memberProjectRefs };
  return resolveActiveCheckout(projects, group, page, thread, connectedIds);
}
