import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { useShownThreadRouteTarget } from "./useShownThreadRouteTarget";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "./useSettings";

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
      <output>{`${label} in ${shownScope ?? "every thread"}`}</output>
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

describe("useShownThreadRouteTarget", () => {
  it("keeps the thread that opened Settings or Usage shown, in its project while the bar shows, until the user leaves for another page", async () => {
    using _settings = {
      [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
    };
    await page.viewport(1400, 900);
    const router = createAppRouter("/env-1/thread-a?scope=project-a");
    await router.load();
    // The hook reads thread params and modal paths from real routes, which the default router lacks.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const shown = screen.getByRole("status");
    const expectShown = (text: string) => expect.element(shown).toHaveTextContent(text);
    const showBar = (sidebarProjectBarEnabled: boolean) =>
      act(() => persistClientSettingsPatch({ sidebarProjectBarEnabled }));
    await expectShown("thread-a in project-a");

    await act(() => router.navigate({ to: "/settings/general" }));
    await expectShown("thread-a in project-a");
    await showBar(false);
    await expectShown("thread-a in every thread");
    await showBar(true);
    await act(() => router.navigate({ to: "/usage" }));
    await expectShown("thread-a in project-a");

    await act(() => router.navigate({ href: "/env-1/thread-b?scope=project-b" }));
    await expectShown("thread-b in project-b");
    await act(() => router.navigate({ to: "/new" }));
    await expectShown("none in every thread");
    await act(() => router.navigate({ to: "/settings/general" }));
    await expectShown("none in every thread");
  });
});
