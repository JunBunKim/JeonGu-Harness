import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { environmentCatalog } from "~/connection/catalog";
import * as primaryAuth from "~/environments/primary/auth";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentShell, environmentSnapshotAtom } from "~/state/shell";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(
  history: ReadonlyArray<string> = [],
  options?: Parameters<typeof installFakeEnvironment>[1],
) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second], options));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${second.id}`));
  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router: screen.router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("listbox", { name: "Recent searches" }),
    clearHistory: screen.getByRole("button", { name: "Clear search history" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results } = await openSearchApp();
  await using _app = app;
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  // The mounted second row moves up, and a click on it must use its new place and query.
  await userEvent.fill(search, "search-second");
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  expect(useSearchQueryHistoryStore.getState().queries[0]).toBe("search-second");
});

it("finds threads by the project group's name their rows show", async () => {
  const repositoryIdentity = {
    canonicalKey: "github.com/acme/render",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/render.git",
    },
    name: "render",
    displayName: "acme/render",
  };
  // A group takes the repository's name only once it holds a second copy.
  const { app, search, results } = await openSearchApp([], {
    repositoryIdentity,
    extraProjects: [
      { id: ProjectId.make("project-render-copy"), title: "render-copy", repositoryIdentity },
    ],
  });
  await using _app = app;
  await userEvent.fill(search, "acme");
  await expect.element(results.getByRole("option")).toHaveLength(2);
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch, clearHistory } = await openSearchApp([
    "search-",
  ]);
  await using _app = app;
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  const saved = recent.getByRole("option", { name: "search-", exact: true });
  await expect.element(saved).toBeVisible();
  await userEvent.fill(search, "no matching thread");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent.getByRole("option", { name: "no matching thread" })).toBeVisible();
  await saved.click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await expect.element(saved).toHaveLength(1);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(search).toHaveValue("search-");
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  await clearHistory.click();
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent, clearHistory } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await expect.element(recent.getByRole("option", { name: "other tab" })).toBeVisible();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent.getByRole("option", { name: "search-" })).toBeVisible();
  await expect.element(recent.getByRole("option", { name: "session only" })).toBeVisible();
  await clearHistory.click();
  await expect.element(recent).not.toBeInTheDocument();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const { app } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = projectsLocator.element();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});

const projectKey = "github.com/acme/render";
const laptop = EnvironmentId.make("laptop");

/** Opens the first of `threads` with its project chosen on the bar and a second computer connected. */
async function openChosenProject(
  stack: AsyncDisposableStack,
  {
    threads = [first],
    laptopThreads = true,
    ...server
  }: Parameters<typeof installFakeEnvironment>[1] & {
    readonly threads?: ReadonlyArray<typeof first>;
    readonly laptopThreads?: boolean;
  } = {},
) {
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const settings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(settings));
  stack.use(installFakeEnvironment(threads, server));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );

  // The fake server is the project's computer. A laptop with a project of its own stays connected.
  const studioOnline = Atom.make(true).pipe(Atom.keepAlive);
  const laptopHasCheckout = Atom.make(false).pipe(Atom.keepAlive);
  const repositoryIdentity = {
    canonicalKey: projectKey,
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: `https://${projectKey}.git`,
    },
  };
  const replaceRead = <A,>(
    atom: Atom.Atom<A>,
    read: (get: Atom.AtomContext, original: Atom.Atom<A>["read"]) => A,
  ) => {
    const original = atom.read;
    const spy = vi.spyOn(atom, "read").mockImplementation((get) => read(get, original));
    appAtomRegistry.refresh(atom);
    stack.defer(() => {
      spy.mockRestore();
      appAtomRegistry.refresh(atom);
    });
  };
  const studioState = environmentCatalog.stateAtom(ENVIRONMENT_ID);
  const studioShell = environmentShell.stateAtom(ENVIRONMENT_ID);
  replaceRead(environmentCatalog.catalogValueAtom, (get, original) => {
    const catalog = original(get);
    const studio = catalog.entries.get(ENVIRONMENT_ID);
    if (studio === undefined) return catalog;
    const target = new BearerConnectionTarget({
      environmentId: laptop,
      label: "Laptop",
      connectionId: "laptop",
    });
    return { ...catalog, entries: new Map([...catalog.entries, [laptop, { ...studio, target }]]) };
  });
  replaceRead(studioState, (get, original) =>
    get(studioOnline)
      ? original(get)
      : AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "offline" as const }),
  );
  replaceRead(environmentCatalog.stateAtom(laptop), () =>
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" as const }),
  );
  replaceRead(serverEnvironment.configValueAtom(laptop), (get) =>
    get(serverEnvironment.configValueAtom(ENVIRONMENT_ID)),
  );
  replaceRead(environmentSession.sessionStateAtom(laptop), (get) =>
    get(environmentSession.sessionStateAtom(ENVIRONMENT_ID)),
  );
  replaceRead(environmentSnapshotAtom(ENVIRONMENT_ID), (get, original) => {
    const snapshot = original(get);
    if (!snapshot) return snapshot;
    return {
      ...snapshot,
      projects: snapshot.projects.map((project) => ({
        ...project,
        repositoryIdentity,
      })),
    };
  });
  replaceRead(environmentShell.stateAtom(laptop), (get) =>
    AsyncResult.map(get(studioShell), (shell) => ({
      ...shell,
      snapshot: Option.map(shell.snapshot, (snapshot) => ({
        ...snapshot,
        projects: snapshot.projects.map((project) => ({
          ...project,
          id: ProjectId.make("laptop-project"),
          title: "laptop-project",
          workspaceRoot: "/workspace/laptop-project",
          repositoryIdentity: get(laptopHasCheckout) ? repositoryIdentity : null,
        })),
        threads: (laptopThreads ? snapshot.threads.slice(0, 1) : []).map((thread) => ({
          ...thread,
          id: ThreadId.make("laptop-thread"),
          projectId: ProjectId.make("laptop-project"),
          title: "Laptop thread",
        })),
      })),
    })),
  );
  const ownScope = [`${laptop}:/workspace/laptop-project`];
  useUiStateStore.setState({ sidebarProjectScopeKeys: ownScope });

  await page.viewport(1400, 900);
  const scope = encodeURIComponent(projectKey);
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${threads[0]!.id}?scope=${scope}`));
  const sidebar = app.getByRole("navigation", { name: "Threads", exact: true });
  return {
    app,
    sidebar,
    studioOnline,
    laptopHasCheckout,
    ownScope,
  };
}

it("keeps an offline project open on the bar and the user's own filter as it was", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar, studioOnline, laptopHasCheckout, ownScope } =
    await openChosenProject(stack);
  const thread = sidebar.getByText(first.title);
  const laptopThread = sidebar.getByText("Laptop thread");
  const offline = sidebar.getByText("This project’s computer is offline.");
  const menu = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const openMenu = () =>
    sidebar.getByText("render", { exact: true }).first().click({ button: "right" });
  const expectOwnScope = () =>
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(ownScope);
  await expect.element(thread).toBeVisible();
  await expect.element(offline).not.toBeInTheDocument();

  await act(() => appAtomRegistry.set(studioOnline, false));
  await expect.element(offline).toBeVisible();
  await expect.element(thread).toBeVisible();
  await expect.element(laptopThread).not.toBeInTheDocument();
  await openMenu();
  for (const name of ["New thread", "Copy path"]) await expect.element(menu(name)).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  expectOwnScope();

  // Back on every thread, the user's own filter still hides the open one.
  await app.getByRole("button", { name: "Every thread" }).click();
  await expect.element(laptopThread).toBeVisible();
  await expect.element(thread).not.toBeInTheDocument();
  expectOwnScope();
  await app.getByRole("button", { name: "render", exact: true }).click();
  await expect.element(thread).toBeVisible();
  await expect.element(laptopThread).not.toBeInTheDocument();

  // A second computer that has the project is enough to work in it.
  await act(() => appAtomRegistry.set(laptopHasCheckout, true));
  await expect.element(laptopThread).toBeVisible();
  await expect.element(offline).not.toBeInTheDocument();
  await openMenu();
  await expect.element(menu("New thread")).toBeEnabled();
  await userEvent.keyboard("{Escape}");
  await act(() => appAtomRegistry.set(studioOnline, true));

  // Hiding the open project leads to every thread, and the open thread stays.
  await openMenu();
  await menu("Hide from project bar").click();
  await expect
    .element(app.getByRole("button", { name: "render", exact: true }))
    .not.toBeInTheDocument();
  await expectPlace(app.router, { at: `/${ENVIRONMENT_ID}/${first.id}`, search: {} });
  await expect
    .element(app.getByRole("button", { name: "Every thread" }))
    .toHaveAttribute("aria-current", "page");
  expectOwnScope();
});

it("keeps the user's own filter after a search in the chosen project opened another thread", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar, ownScope } = await openChosenProject(stack, { threads: [first, second] });
  await expect.element(sidebar.getByText(second.title)).toBeVisible();
  await userEvent.fill(app.getByRole("combobox", { name: "Search threads" }), "search-second");
  const results = app.getByRole("listbox", { name: "Thread search results" });
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await expectPlace(app.router, {
    at: `/${ENVIRONMENT_ID}/${second.id}`,
    search: { scope: projectKey },
  });

  await app.getByRole("button", { name: "Every thread" }).click();
  await expect.element(sidebar.getByText("Laptop thread")).toBeVisible();
  await expect.element(sidebar.getByText(second.title)).not.toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(ownScope);
});

it("drops a selection across projects once one of them is chosen on the bar", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar } = await openChosenProject(stack);
  await act(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
  await app.getByRole("button", { name: "Every thread" }).click();
  const selected = () => useThreadSelectionStore.getState().selectedThreadKeys.size;
  await sidebar.getByText("Laptop thread").click({ modifiers: ["ControlOrMeta"] });
  await expect.poll(selected).toBe(2);
  await app.getByRole("button", { name: "render", exact: true }).click();
  await expect.element(sidebar.getByText("Laptop thread")).not.toBeInTheDocument();
  await expect.poll(selected).toBe(0);
});

/** Waits for the address to show `expected`. A draft counts as the computer it is on. */
const expectPlace = (
  router: Awaited<ReturnType<typeof openApp>>["router"],
  expected: { readonly at: string; readonly search: object },
) =>
  vi.waitFor(() => {
    const { pathname, search } = router.state.location;
    const draftId = /^\/draft\/(.+)$/.exec(pathname)?.[1];
    const draft =
      draftId && useComposerDraftStore.getState().getDraftSession(DraftId.make(draftId));
    expect({ at: draft ? `draft on ${draft.environmentId}` : pathname, search }).toEqual(expected);
  });

it("keeps the chosen project across archive, Undo, the command palette and thread groups", async () => {
  await using stack = new AsyncDisposableStack();
  const thread = threadWithHistory("bar-flow", 1);
  const { app, sidebar } = await openChosenProject(stack, {
    threads: [thread, { ...second, group: { id: "release", name: "Release" } }],
    settings: { threadGroupsEnabled: true },
    laptopThreads: false,
    acceptCommands: true,
  });
  const search = { scope: projectKey };
  const draft = { at: `draft on ${ENVIRONMENT_ID}`, search };
  await expect.element(sidebar.getByText(thread.title)).toBeVisible();

  await sidebar.getByText(thread.title).click({ button: "right" });
  const archive = page.getByRole("menuitem", { name: /^Archive/ });
  await expect.element(archive).toBeVisible();
  await archive.click();
  await expectPlace(app.router, draft);
  await sidebar.getByRole("button", { name: /undo$/i }).click();
  await expectPlace(app.router, { at: `/${ENVIRONMENT_ID}/${thread.id}`, search });

  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("option", { name: /^New thread in render/ }).click();
  await expectPlace(app.router, draft);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await sidebar.getByText(second.title).click();
  await expectPlace(app.router, { at: `/${ENVIRONMENT_ID}/${second.id}`, search });
  await sidebar.getByRole("button", { name: "Group actions for Release" }).click();
  await page.getByRole("menuitem", { name: "New thread in group" }).click();
  await expectPlace(app.router, draft);
});
