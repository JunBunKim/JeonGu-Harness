import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { readArchivedProject } from "../../lib/archivedThreadsState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject } from "../../state/entities";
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
  const search = router.state?.location?.search as Record<string, unknown> | undefined;
  const scope = parseScopeSearchParam(search?.scope);
  if (scope === undefined || appAtomRegistry.get(botsAvailabilityAtom) === "off") return undefined;
  return scope;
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
  readonly page: ReturnType<typeof botCheckoutPage>;
}

/** Captures a Bot checkout's computer and folder before an async command so later navigation can fail closed. */
export function captureBotCheckout(
  projectKey: string,
  projectRef: ScopedProjectRef,
): CapturedBotCheckout {
  const page = botCheckoutPage(projectKey, projectRef);
  return {
    projectKey,
    projectRef,
    openedRoot: page.search.root,
    page,
  };
}

/** Captures the open address's Bot checkout if the current route is in a Bot scope. */
export function captureAddressBotCheckout(
  router: AnyRouter,
  projectRef: ScopedProjectRef,
): CapturedBotCheckout | null {
  const scope = readAddressBotScope(router);
  return scope ? captureBotCheckout(scope, projectRef) : null;
}

/** Whether a checkout captured before an async command is still connected, active, and at the same folder. */
export function isCapturedBotCheckoutUsable(checkout: CapturedBotCheckout): boolean {
  return (
    checkout.openedRoot !== undefined &&
    readUsableCheckout(appAtomRegistry, checkout.projectRef, checkout.openedRoot) !== null
  );
}

/**
 * Navigates after an async command finishes on a previously captured Bot checkout: runs
 * `whenUsable` while that checkout is still connected, active, and at the same folder, or locks to
 * its project page otherwise.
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

/**
 * Plans where a Bot project goes once its open thread is put away: `whenUsable` while the captured
 * checkout is still connected, active, and at the same folder, or its locked project page otherwise.
 */
export function planBotCheckoutReturn(
  router: AnyRouter,
  projectKey: string,
  projectRef: ScopedProjectRef,
  whenUsable: (projectRef: ScopedProjectRef, checkout: CapturedBotCheckout) => unknown,
  opts: { readonly replace?: boolean } = {},
): () => Promise<unknown> {
  const checkout = captureBotCheckout(projectKey, projectRef);
  return () => navigateCapturedBotCheckoutReturn(router, checkout, whenUsable, opts);
}
