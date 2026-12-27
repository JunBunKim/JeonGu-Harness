import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { getClientSettings } from "../../hooks/useSettings";
import { readArchivedProject } from "../../lib/archivedThreadsState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildPhysicalToLogicalProjectKeyMap } from "../../sidebarProjectGrouping";
import { readProject, readThreadShell } from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentProjects } from "../../state/projects";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../../threadRoutes";
import {
  parseScopeSearchParam,
  resolveActiveScope,
  resolveShellScope,
} from "./jeonguScopeRail.logic";
import { resolveActiveCheckout } from "./jeonguSpecialistView.logic";
import { botsAvailabilityAtom } from "./useBotsEnabled";

export const readGrouping = (registry: AtomRegistry.AtomRegistry) => ({
  projects: registry.get(environmentProjects.projectsAtom),
  settings: selectProjectGroupingSettings(getClientSettings()),
  primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
});

/**
 * The Bot project `project` is in, as the rail groups it: every record of one folder shares a key.
 * Null for a project the rail never lists. With `includeUnlisted`, a project just added, which
 * `grouping` does not hold yet, is grouped with the others.
 */
export function resolveBotProjectKey(
  project: EnvironmentProject | null,
  grouping: Parameters<typeof buildPhysicalToLogicalProjectKeyMap>[0],
  opts?: { readonly includeUnlisted?: boolean },
): string | null {
  if (project === null || project.isScratch || project.archivedAt != null) return null;
  const listed = grouping.projects.some(
    (p) => p.environmentId === project.environmentId && p.id === project.id,
  );
  if (!listed && !opts?.includeUnlisted) return null;
  const projects = listed ? grouping.projects : [...grouping.projects, project];
  return (
    buildPhysicalToLogicalProjectKeyMap({ ...grouping, projects }).get(
      derivePhysicalProjectKey(project),
    ) ?? null
  );
}

/** Whether `project` is live and grouped under `projectKey` now, as the Bot rail groups it. */
function isBotProjectMember(
  registry: AtomRegistry.AtomRegistry,
  project: EnvironmentProject,
  projectKey: string,
): boolean {
  return resolveBotProjectKey(project, readGrouping(registry)) === projectKey;
}

/**
 * The active project `ref` names, even while its computer is away. With `openedRoot`, the project
 * must also still be in the folder it had when the user was offered the action. With `projectKey`,
 * it must still belong to that Bot project.
 */
function readSameCheckout(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, projectId }: ScopedProjectRef,
  openedRoot?: string,
  projectKey?: string,
): EnvironmentProject | null {
  const project = registry
    .get(environmentProjects.projectsAtom)
    .find((p) => p.environmentId === environmentId && p.id === projectId);
  if (!project || project.archivedAt != null || project.isScratch) return null;
  if (projectKey !== undefined && !isBotProjectMember(registry, project, projectKey)) return null;
  const moved =
    openedRoot !== undefined &&
    normalizeProjectPathForComparison(project.workspaceRoot) !==
      normalizeProjectPathForComparison(openedRoot);
  return moved ? null : project;
}

/**
 * `readSameCheckout`, if its own computer can run it now. Null never means "use another computer":
 * the caller stays on the checkout's page or refuses.
 */
export function readUsableCheckout(
  ...[registry, ref, ...expected]: Parameters<typeof readSameCheckout>
): EnvironmentProject | null {
  const connected = registry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  return connected.includes(ref.environmentId)
    ? readSameCheckout(registry, ref, ...expected)
    : null;
}

/**
 * The Bot project the open address names in `?scope=`. It holds while the last computer with bots
 * on is away, as the app shell does, so nothing the user starts then lands outside the project.
 */
export function readAddressBotScope(router: AnyRouter): string | undefined {
  const search = router.state?.location?.search as Record<string, unknown> | undefined;
  const scope = parseScopeSearchParam(search?.scope);
  if (scope === undefined || appAtomRegistry.get(botsAvailabilityAtom) === "off") return undefined;
  return scope;
}

/**
 * The `?scope=` search `draftId` takes once it moves to `project`: that project's, or none for a
 * scratch project, which has no Bot page. Undefined when the draft is not open in a Bot project.
 */
export function readMovedDraftSearch(
  router: AnyRouter,
  draftId: DraftId,
  project: EnvironmentProject,
  isScratch: boolean,
): { readonly scope?: string } | undefined {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "draft" || target.draftId !== draftId) return undefined;
  if (readAddressBotScope(router) === undefined) return undefined;
  if (isScratch) return {};
  const scope = resolveBotProjectKey(project, readGrouping(appAtomRegistry), {
    includeUnlisted: true,
  });
  return scope === null ? {} : { scope };
}

/** Whether `draftId` still exists and is still in the project `ref` names. */
export function isDraftInProject(draftId: DraftId, ref: ScopedProjectRef): boolean {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  return session?.environmentId === ref.environmentId && session.projectId === ref.projectId;
}

/**
 * Where a new thread starts while a Bot project is open, as its page's own New thread button does.
 * Undefined in the ordinary app. Without a `projectRef` the project is missing, its computer is
 * away or none is chosen, so the caller starts nothing instead of using another one.
 */
export function readBotNewThreadTarget(
  router: AnyRouter,
): { readonly projectKey: string; readonly projectRef: ScopedProjectRef | null } | undefined {
  const { pathname, search } = router.state.location;
  const scope = resolveShellScope(
    appAtomRegistry.get(botsAvailabilityAtom),
    pathname,
    parseScopeSearchParam(search.scope),
  );
  if (scope.kind !== "project") return undefined;
  const { projectKey } = scope;
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const drafts = useComposerDraftStore.getState();
  const draftId = target?.kind === "draft" ? target.draftId : null;
  const threadRef = resolveActiveThreadRouteRef(
    target,
    null,
    draftId && drafts.getPromotedDraftRedirect(draftId),
  );
  const thread =
    (draftId && drafts.getDraftSession(draftId)) ?? (threadRef && readThreadShell(threadRef));
  if (target && !thread) return { projectKey, projectRef: null };
  const { projects, settings, primaryEnvironmentId } = readGrouping(appAtomRegistry);
  const group = buildProjectGroups({
    projects,
    settings,
    preferredEnvironmentId: primaryEnvironmentId,
  }).find((candidate) => candidate.key === projectKey);
  const { member } = resolveActiveCheckout(
    projects,
    group && {
      members: group.members.map(({ project }) => project),
      refs: group.memberProjectRefs,
    },
    resolveActiveScope(pathname).kind === "project"
      ? { env: parseScopeSearchParam(search.env), root: parseScopeSearchParam(search.root) }
      : undefined,
    thread,
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
  );
  return { projectKey, projectRef: member && scopeProjectRef(member.environmentId, member.id) };
}

/**
 * The Bot project's page, naming the checkout so it stays locked to that computer even while it is
 * away. Read this before a command that can remove the project's last trace.
 */
export function botCheckoutPage(
  projectKey: string,
  { environmentId, projectId }: { environmentId: EnvironmentId; projectId?: ProjectId | undefined },
) {
  const ref = projectId && { environmentId, projectId };
  const root = (ref && (readProject(ref) ?? readArchivedProject(ref)))?.workspaceRoot;
  return {
    to: "/bots/$projectKey",
    params: { projectKey },
    search: { env: environmentId, ...(root ? { root } : {}) },
  } as const;
}

export interface CapturedBotCheckout {
  readonly projectKey: string;
  readonly projectRef: ScopedProjectRef;
  readonly openedRoot: string | undefined;
  /** False when the checkout was another project's or gone, so nothing may open it in this one. */
  readonly inScopeAtCapture: boolean;
  /** The folder of every checkout the Bot project had, by scoped project key. */
  readonly scopeMemberRoots: ReadonlyMap<string, string>;
  readonly page: ReturnType<typeof botCheckoutPage>;
}

/** Captures a Bot checkout's computer and folder before an async command so later navigation can fail closed. */
export function captureBotCheckout(
  projectKey: string,
  projectRef: ScopedProjectRef,
): CapturedBotCheckout {
  const page = botCheckoutPage(projectKey, projectRef);
  const scopeMemberRoots = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .filter((project) => isBotProjectMember(appAtomRegistry, project, projectKey))
      .map((project) => [
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
        project.workspaceRoot,
      ]),
  );
  return {
    projectKey,
    projectRef,
    openedRoot: page.search.root,
    inScopeAtCapture: scopeMemberRoots.has(scopedProjectKey(projectRef)),
    scopeMemberRoots,
    page,
  };
}

/** Another checkout of the captured Bot project, held to the folder it had at that same moment. */
export function captureCandidateBotCheckout(
  captured: CapturedBotCheckout,
  projectRef: ScopedProjectRef,
): CapturedBotCheckout {
  const openedRoot = captured.scopeMemberRoots.get(scopedProjectKey(projectRef));
  return {
    ...captured,
    projectRef,
    openedRoot,
    inScopeAtCapture: openedRoot !== undefined,
    page: {
      ...captured.page,
      search: { env: projectRef.environmentId, ...(openedRoot ? { root: openedRoot } : {}) },
    },
  };
}

/**
 * Captures the open address's Bot checkout if the current route is in a Bot scope. A thread of
 * another project still gets one, never null, so the caller stays in Bots and refuses it.
 */
export function captureAddressBotCheckout(
  router: AnyRouter,
  projectRef: ScopedProjectRef,
): CapturedBotCheckout | null {
  const scope = readAddressBotScope(router);
  return scope ? captureBotCheckout(scope, projectRef) : null;
}

const isCapturedCheckout = (
  { inScopeAtCapture, projectRef, openedRoot, projectKey }: CapturedBotCheckout,
  read: typeof readSameCheckout,
): boolean =>
  inScopeAtCapture &&
  openedRoot !== undefined &&
  read(appAtomRegistry, projectRef, openedRoot, projectKey) !== null;

/** Whether a captured checkout is still active, in its folder and in its Bot project, connected or not. */
export const isCapturedBotCheckoutSame = (checkout: CapturedBotCheckout): boolean =>
  isCapturedCheckout(checkout, readSameCheckout);

/** Whether a captured checkout is still connected, active, in its folder and in its Bot project. */
export const isCapturedBotCheckoutUsable = (checkout: CapturedBotCheckout): boolean =>
  isCapturedCheckout(checkout, readUsableCheckout);

/** The `?scope=` that keeps a captured Bot checkout's thread or draft inside its project. */
export function botCheckoutSearch(checkout: CapturedBotCheckout | null | undefined) {
  return checkout?.inScopeAtCapture ? { search: { scope: checkout.projectKey } } : {};
}

/**
 * Navigates after an async command finishes on a previously captured Bot checkout: runs
 * `whenUsable` while that checkout is still usable, or locks to its project page otherwise.
 */
export async function navigateCapturedBotCheckoutReturn(
  router: AnyRouter,
  checkout: CapturedBotCheckout,
  whenUsable: (projectRef: ScopedProjectRef, checkout: CapturedBotCheckout) => unknown,
  opts: { readonly replace?: boolean } = {},
): Promise<unknown> {
  if (isCapturedBotCheckoutUsable(checkout)) {
    return await whenUsable(checkout.projectRef, checkout);
  }
  return await router.navigate({
    ...checkout.page,
    ...(opts.replace ? { replace: true } : {}),
  });
}
