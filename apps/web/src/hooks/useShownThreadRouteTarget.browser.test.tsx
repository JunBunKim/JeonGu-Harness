import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { anyEnvironmentStartingAtom } from "../components/workflows/useWorkflowEnvironmentIds";
import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { useShownThreadRouteTarget } from "./useShownThreadRouteTarget";

function ShownThread() {
  const { shownTarget, shownScope } = useShownThreadRouteTarget();
  const label =
    shownTarget === null
      ? "none"
      : shownTarget.kind === "server"
        ? shownTarget.threadRef.threadId
        : shownTarget.draftId;
  return (
    <>
      <output>{`${label} in ${shownScope ?? "Classic"}`}</output>
      <Outlet />
    </>
  );
}

function createAppRouter(initialPath: string) {
  const rootRoute = createRootRoute({ component: ShownThread });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$environmentId/$threadId",
  });
  const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "settings" });
  const settingsGeneralRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "general",
  });
  const usageRoute = createRoute({ getParentRoute: () => rootRoute, path: "usage" });
  const newRoute = createRoute({ getParentRoute: () => rootRoute, path: "new" });
  return createRouter({
    routeTree: rootRoute.addChildren([
      threadRoute,
      settingsRoute.addChildren([settingsGeneralRoute]),
      usageRoute,
      newRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

/** One computer, whose connection and Bots setting the test changes. */
function setup() {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (each) => each.dispose());
  const id = EnvironmentId.make("env-1");
  const computer = Atom.make({ connected: true, botsEnabled: true }).pipe(Atom.keepAlive);
  const replaceRead = <A,>(atom: Atom.Atom<A>, read: (get: Atom.AtomContext) => unknown) =>
    stack.use(vi.spyOn(atom, "read").mockImplementation(read as Atom.Atom<A>["read"]));
  replaceRead(environmentCatalog.catalogValueAtom, () => ({
    isReady: true,
    entries: new Map([[id, { target: { environmentId: id }, enabled: true }]]),
  }));
  replaceRead(environmentSummaries.connectedEnvironmentIdsAtom, (get) =>
    get(computer).connected ? [id] : [],
  );
  replaceRead(
    environmentPresentations.serverConfigsAtom,
    (get) => new Map([[id, { settings: { botsEnabled: get(computer).botsEnabled } }]]),
  );
  replaceRead(anyEnvironmentStartingAtom, () => false);
  return Object.assign(stack, {
    registry,
    change: (next: { readonly connected: boolean; readonly botsEnabled: boolean }) =>
      act(() => registry.set(computer, next)),
  });
}

describe("useShownThreadRouteTarget", () => {
  it("keeps the thread that opened Settings or Usage shown, in its Bot project while Bots are not off, until the user leaves for another page", async () => {
    using computers = setup();
    const router = createAppRouter("/env-1/thread-a?scope=project-a");
    await router.load();
    // The hook reads thread params and modal paths from real routes, which the default router lacks.
    await using screen = await render(
      <RegistryContext value={computers.registry}>
        <RouterProvider router={router} />
      </RegistryContext>,
      { router: false },
    );
    const shown = screen.getByRole("status");
    const expectShown = (text: string) => expect.element(shown).toHaveTextContent(text);
    await expectShown("thread-a in project-a");

    await act(() => router.navigate({ to: "/settings/general" }));
    await expectShown("thread-a in project-a");
    await computers.change({ connected: false, botsEnabled: true });
    await expectShown("thread-a in project-a");
    await computers.change({ connected: true, botsEnabled: false });
    await expectShown("thread-a in Classic");
    await computers.change({ connected: true, botsEnabled: true });

    await act(() => router.navigate({ to: "/usage" }));
    await expectShown("thread-a in project-a");

    await act(() => router.navigate({ href: "/env-1/thread-b?scope=project-b" }));
    await computers.change({ connected: false, botsEnabled: true });
    await expectShown("thread-b in project-b");
    await computers.change({ connected: true, botsEnabled: false });
    await expectShown("thread-b in Classic");

    await act(() => router.navigate({ to: "/new" }));
    await expectShown("none in Classic");

    await act(() => router.navigate({ to: "/settings/general" }));
    await expectShown("none in Classic");
  });
});
