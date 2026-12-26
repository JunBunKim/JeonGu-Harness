import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { environmentSummaries } from "../../state/presentation";
import { resolveMenuCheckout } from "./jeonguScopeRail.logic";
import { useActiveCheckout } from "./useActiveCheckout";

const PC = EnvironmentId.make("env-pc");
const LAPTOP = EnvironmentId.make("env-laptop");
const SITE = ProjectId.make("site");
const pc = { id: SITE, environmentId: PC, workspaceRoot: "/pc/site" };
const laptop = { id: SITE, environmentId: LAPTOP, workspaceRoot: "/laptop/site" };

/** The checkout New thread and Copy path act on, while the draft at `/draft/$draftId` is open. */
function MenuPlace({ members }: { readonly members: ReadonlyArray<typeof pc> }) {
  const project = { ...pc, projectKey: "site", memberProjects: members };
  const checkout = useActiveCheckout(project as unknown as SidebarProjectSnapshot);
  return resolveMenuCheckout(checkout, pc)?.workspaceRoot ?? "refused";
}

async function menuPlaceOnDraft(
  draftId: string,
  members: ReadonlyArray<typeof pc>,
  connected: ReadonlyArray<EnvironmentId>,
) {
  const connectedAtom = environmentSummaries.connectedEnvironmentIdsAtom;
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(connectedAtom, connected)],
  });
  registry.mount(connectedAtom);
  const root = createRootRoute();
  const draft = createRoute({
    getParentRoute: () => root,
    path: "/draft/$draftId",
    component: () => <MenuPlace members={members} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([draft]),
    history: createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();
  // The draft route has to match, which the test router's single root route cannot do.
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return screen.container.textContent;
}

it("keeps a draft's project menu on the draft's own computer and never on another", async () => {
  const draftId = "draft-on-laptop";
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(LAPTOP, SITE), DraftId.make(draftId), {
      threadId: ThreadId.make("thread-on-laptop"),
    });
  const places = {
    bothConnected: await menuPlaceOnDraft(draftId, [pc, laptop], [PC, LAPTOP]),
    laptopDisconnected: await menuPlaceOnDraft(draftId, [pc, laptop], [PC]),
    laptopRemoved: await menuPlaceOnDraft(draftId, [pc], [PC]),
    draftGone: await menuPlaceOnDraft("draft-gone", [pc], [PC]),
  };
  expect(places).toEqual({
    bothConnected: "/laptop/site",
    laptopDisconnected: "refused",
    laptopRemoved: "refused",
    draftGone: "refused",
  });
});
