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
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { dismissContextMenu } from "../../contextMenuFallback";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { resolveMenuCheckout } from "./jeonguScopeRail.logic";
import { useActiveCheckout } from "./useActiveCheckout";
import { useJeonGuProjectContextMenu } from "./useJeonGuProjectContextMenu";

const PC = EnvironmentId.make("env-pc");
const LAPTOP = EnvironmentId.make("env-laptop");
const SITE = ProjectId.make("site");
const pc = { id: SITE, environmentId: PC, workspaceRoot: "/pc/site" };
const laptop = { id: SITE, environmentId: LAPTOP, workspaceRoot: "/laptop/site" };

type Members = ReadonlyArray<typeof pc>;
const groupOf = (members: Members) =>
  ({ ...pc, projectKey: "site", memberProjects: members }) as unknown as SidebarProjectSnapshot;

/** The checkout New thread and Copy path act on, while the page at the test's path is open. */
function MenuPlace({ members }: { readonly members: Members }) {
  const checkout = useActiveCheckout(groupOf(members));
  return resolveMenuCheckout(checkout, pc)?.workspaceRoot ?? "refused";
}

/** A Bot rail tile. `open` is false for a project other than the one on screen. */
function Tile({ open, onMenu }: { readonly open: boolean; onMenu: (menu: Promise<void>) => void }) {
  const group = groupOf([pc, laptop]);
  const checkout = useActiveCheckout(group);
  const { openProjectMenu } = useJeonGuProjectContextMenu();
  return (
    <button
      type="button"
      onContextMenu={(event) => onMenu(openProjectMenu(event, group, open ? checkout : undefined))}
    >
      Site
    </button>
  );
}

/** Changes a seeded derived atom. The registry's own `set` takes only writable atoms. */
function override<A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>, value: A) {
  const node = registry.ensureNode(atom) as unknown as { setValue: (next: A) => void };
  node.setValue(value);
}

async function renderAt(
  path: string,
  connected: ReadonlyArray<EnvironmentId>,
  component: () => ReactNode,
) {
  const connectedAtom = environmentSummaries.connectedEnvironmentIdsAtom;
  const { projectsAtom } = environmentProjects;
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(connectedAtom, connected),
      Atom.initialValue(projectsAtom, [pc, laptop] as never),
    ],
  });
  registry.mount(connectedAtom);
  registry.mount(projectsAtom);
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/draft/$draftId", component }),
      createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId", component }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();
  // The draft and thread routes have to match, which the test router's single root route cannot do.
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return {
    ...screen,
    router,
    setConnected: (ids: ReadonlyArray<EnvironmentId>) =>
      act(() => override(registry, connectedAtom, ids)),
    setProjects: (projects: ReadonlyArray<object>) =>
      act(() => override(registry, projectsAtom, projects as never)),
  };
}

async function menuPlaceAt(
  path: string,
  members: Members,
  connected: ReadonlyArray<EnvironmentId>,
) {
  await using screen = await renderAt(path, connected, () => <MenuPlace members={members} />);
  return screen.container.textContent;
}

function draftOnLaptop(draftId: string) {
  const id = DraftId.make(draftId);
  const threadId = ThreadId.make(`thread-of-${draftId}`);
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(LAPTOP, SITE), id, { threadId });
  return { id, threadId, path: `/draft/${draftId}` };
}

it("keeps a thread's or draft's project menu on its own computer and never on another", async () => {
  const { path } = draftOnLaptop("draft-on-laptop");
  const drafts = {
    bothConnected: await menuPlaceAt(path, [pc, laptop], [PC, LAPTOP]),
    laptopDisconnected: await menuPlaceAt(path, [pc, laptop], [PC]),
    laptopRemoved: await menuPlaceAt(path, [pc], [PC]),
    draftGone: await menuPlaceAt("/draft/draft-gone", [pc], [PC]),
  };
  expect(drafts).toEqual({
    bothConnected: "/laptop/site",
    laptopDisconnected: "refused",
    laptopRemoved: "refused",
    draftGone: "refused",
  });

  // Neither thread is in the registry, so the folder it belongs to is unknown.
  const promoted = draftOnLaptop("draft-promoted");
  const store = useComposerDraftStore.getState();
  store.markDraftThreadPromoting(promoted.id);
  store.finalizePromotedDraftThread(promoted.id);
  expect(store.getPromotedDraftRedirect(promoted.id)).toEqual({
    environmentId: LAPTOP,
    threadId: promoted.threadId,
  });
  const unloaded = {
    serverThread: await menuPlaceAt(`/${LAPTOP}/thread-unloaded`, [laptop], [LAPTOP]),
    promotedDraft: await menuPlaceAt(promoted.path, [laptop], [LAPTOP]),
  };
  expect(unloaded).toEqual({ serverThread: "refused", promotedDraft: "refused" });
});

it("refuses New thread and Copy path once the menu's checkout is gone, without using another", async () => {
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  type App = Awaited<ReturnType<typeof renderAt>>;
  /** Opens the menu, runs `change` while it is open, then picks `item`. */
  const pick = async (
    item: string,
    change?: (app: App) => Promise<void>,
    { open = true, connected = [PC, LAPTOP] } = {},
  ) => {
    copy.mockClear();
    const { path } = draftOnLaptop("draft-menu");
    let menu: Promise<void> | undefined;
    await using app = await renderAt(path, connected, () => (
      <Tile open={open} onMenu={(shown) => (menu = shown)} />
    ));
    await app.getByRole("button", { name: "Site" }).click({ button: "right" });
    const choice = page.getByRole("menuitem", { name: item });
    await expect.element(choice).toBeVisible();
    if (choice.element().matches(":disabled")) {
      dismissContextMenu();
      return "disabled";
    }
    await change?.(app);
    await choice.click();
    await act(() => menu);
    return copy.mock.calls[0]?.[0] ?? app.router.history.location.href.replace(path, "stayed");
  };
  const disconnect = (app: App) => app.setConnected([PC]);
  const remove = (app: App) => app.setProjects([pc]);
  const archive = (app: App) => app.setProjects([pc, { ...laptop, archivedAt: "x" }]);
  const moveTo = (workspaceRoot: string) => (app: App) =>
    app.setProjects([pc, { ...laptop, workspaceRoot }]);

  expect({
    newThread: await pick("New thread"),
    copyPath: await pick("Copy path"),
    // A project that is not open may use any connected computer, and only a connected one.
    otherOnLaptop: await pick("Copy path", undefined, { open: false, connected: [LAPTOP] }),
    otherOffline: await pick("New thread", undefined, { open: false, connected: [] }),
  }).toEqual({
    newThread: "stayed?scope=site",
    copyPath: "/laptop/site",
    otherOnLaptop: "/laptop/site",
    otherOffline: "disabled",
  });
  expect({
    newThreadDisconnected: await pick("New thread", disconnect),
    copyPathDisconnected: await pick("Copy path", disconnect),
    copyPathRemoved: await pick("Copy path", remove),
    newThreadArchived: await pick("New thread", archive),
    // The same project now points at another folder.
    newThreadMoved: await pick("New thread", moveTo("/replacement/site")),
    copyPathMoved: await pick("Copy path", moveTo("/replacement/site")),
    copyPathSameFolder: await pick("Copy path", moveTo("/laptop/site/")),
    // Offered on the PC, so it must not move to the laptop.
    otherProject: await pick("Copy path", (app) => app.setConnected([LAPTOP]), { open: false }),
  }).toEqual({
    newThreadDisconnected: "stayed",
    copyPathDisconnected: "stayed",
    copyPathRemoved: "stayed",
    newThreadArchived: "stayed",
    newThreadMoved: "stayed",
    copyPathMoved: "stayed",
    copyPathSameFolder: "/laptop/site",
    otherProject: "stayed",
  });
});
