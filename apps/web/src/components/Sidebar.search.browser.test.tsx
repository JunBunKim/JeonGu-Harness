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
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentShell, environmentSnapshotAtom } from "~/state/shell";
import { useUiStateStore } from "~/uiStateStore";
import {
  CODEX_PROVIDER,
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
async function openSearchApp(history: ReadonlyArray<string> = []) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second]));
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

/** Opens the first of `threads` in its Bot project, with a second computer connected. */
async function openBotProject(
  stack: AsyncDisposableStack,
  {
    threads = [first],
    laptopThreads = true,
    laptopProviders,
    ...server
  }: Parameters<typeof installFakeEnvironment>[1] & {
    readonly threads?: ReadonlyArray<typeof first>;
    readonly laptopThreads?: boolean;
    readonly laptopProviders?: ReadonlyArray<unknown>;
  } = {},
) {
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.use(installFakeEnvironment(threads, { settings: { botsEnabled: true }, ...server }));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );

  // The fake server is the project's computer. A laptop with a project of its own stays connected.
  const studioOnline = Atom.make(true).pipe(Atom.keepAlive);
  const studioRoot = Atom.make("/workspace/render").pipe(Atom.keepAlive);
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
  replaceRead(serverEnvironment.configValueAtom(laptop), (get) => {
    const config = get(serverEnvironment.configValueAtom(ENVIRONMENT_ID));
    return config && laptopProviders
      ? { ...config, providers: laptopProviders as typeof config.providers }
      : config;
  });
  replaceRead(environmentSession.sessionStateAtom(laptop), (get) =>
    get(environmentSession.sessionStateAtom(ENVIRONMENT_ID)),
  );
  replaceRead(environmentSnapshotAtom(ENVIRONMENT_ID), (get, original) => {
    const snapshot = original(get);
    const workspaceRoot = get(studioRoot);
    if (!snapshot) return snapshot;
    return {
      ...snapshot,
      projects: snapshot.projects.map((project) => ({
        ...project,
        workspaceRoot,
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
        threads: (laptopThreads ? snapshot.threads : []).map((thread) => ({
          ...thread,
          id: ThreadId.make("laptop-thread"),
          projectId: ProjectId.make("laptop-project"),
          title: "Laptop thread",
        })),
      })),
    })),
  );
  const classicScope = [`${laptop}:/workspace/laptop-project`];
  useUiStateStore.setState({ sidebarProjectScopeKeys: classicScope });

  await page.viewport(1400, 900);
  const scope = encodeURIComponent(projectKey);
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${threads[0]!.id}?scope=${scope}`));
  const sidebar = app.getByRole("navigation", { name: "Threads", exact: true });
  return {
    app,
    sidebar,
    studioOnline,
    studioRoot,
    studioShell,
    laptopHasCheckout,
    classicScope,
  };
}

it("keeps a Bot project offline without touching Classic filters or switching computers", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar, studioOnline, studioShell, laptopHasCheckout, classicScope } =
    await openBotProject(stack);
  const thread = sidebar.getByText(first.title);
  const newThread = sidebar.getByRole("button", { name: "New thread", exact: true });
  const offline = sidebar.getByText(/^This project is offline\./);
  const expectOpen = async () => {
    await expect.element(thread).toBeVisible();
    await expect.element(newThread).toBeEnabled();
    await expect.element(offline).not.toBeInTheDocument();
  };
  await expectOpen();

  await act(() => appAtomRegistry.set(studioOnline, false));
  await expect.element(newThread).not.toBeInTheDocument();
  await expect.element(offline).toBeVisible();
  await expect.element(sidebar.getByRole("link", { name: "Back to All Bots" })).toBeVisible();
  await expect.element(sidebar.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.element(thread).not.toBeInTheDocument();
  await expect.element(sidebar.getByText("Laptop thread")).not.toBeInTheDocument();
  // The project is only cached now, which is what used to keep its sidebar open.
  const cached = AsyncResult.getOrThrow(appAtomRegistry.get(studioShell)).snapshot;
  expect(Option.getOrThrow(cached).projects).toHaveLength(1);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toBe(classicScope);

  await act(() => appAtomRegistry.set(studioOnline, true));
  await expectOpen();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toBe(classicScope);

  // Back on every thread, the user's own filter is as they left it and still hides the open one.
  await app.getByRole("button", { name: "Classic All-Code" }).click();
  await expect.element(sidebar.getByText("Laptop thread")).toBeVisible();
  await expect.element(thread).not.toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(classicScope);
  await app.getByRole("button", { name: "render", exact: true }).click();
  await expectOpen();

  // With a checkout on the laptop too, disconnecting studio disables actions instead of switching.
  await act(() => appAtomRegistry.set(laptopHasCheckout, true));
  await expect.element(sidebar.getByText("Laptop thread")).toBeVisible();
  await act(() => appAtomRegistry.set(studioOnline, false));
  await expect.element(offline).not.toBeInTheDocument();
  await expect.element(newThread).toBeDisabled();
  await sidebar.getByText("render", { exact: true }).first().click({ button: "right" });
  for (const name of ["New thread", "Copy path"]) {
    await expect.element(page.getByRole("menuitem", { name, exact: true })).toBeDisabled();
  }
  await userEvent.keyboard("{Escape}");
  expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
});

/** Waits for the address to show `expected`. A draft counts as how and where its computer is set. */
const expectPlace = (
  router: Awaited<ReturnType<typeof openApp>>["router"],
  expected: { readonly at: string; readonly search: object },
) =>
  vi.waitFor(() => {
    const { pathname, search } = router.state.location;
    const draftId = /^\/draft\/(.+)$/.exec(pathname)?.[1];
    const draft =
      draftId && useComposerDraftStore.getState().getDraftSession(DraftId.make(draftId));
    const at = draft ? `${draft.environmentSelection} draft on ${draft.environmentId}` : pathname;
    expect({ at, search }).toEqual(expected);
  });

const botProjectPage = {
  at: `/bots/${encodeURIComponent(projectKey)}`,
  search: { env: ENVIRONMENT_ID, root: "/workspace/render" },
};
const botDraft = { at: `manual draft on ${ENVIRONMENT_ID}`, search: { scope: projectKey } };

it("starts a new thread in a Bot thread's folder when a newer record of that folder exists", async () => {
  await using stack = new AsyncDisposableStack();
  const newer = { id: ProjectId.make("project-newer"), updatedAt: "2099-01-01T00:00:00.000Z" };
  const { app, sidebar } = await openBotProject(stack, {
    extraProjects: [{ ...newer, title: "render" }],
  });
  await expect.element(sidebar.getByText(first.title)).toBeVisible();
  const newThread = sidebar.getByRole("button", { name: "New thread", exact: true });
  await expect.element(newThread).toBeEnabled();
  await newThread.click();
  await expectPlace(app.router, botDraft);
});

it("opens a wide Team Room's locked details once its computer must be chosen or is gone", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, laptopHasCheckout } = await openBotProject(stack);
  await act(() => appAtomRegistry.set(laptopHasCheckout, true));
  const openPage = (search: object) =>
    app.router.navigate({ to: "/bots/$projectKey", params: { projectKey }, search });
  const docked = page.getByRole("region", { name: "Workspace details" });
  const locked = page.getByRole("dialog", { name: "Workspace details" });
  for (const search of [{}, { env: "gone", root: "/gone" }]) {
    // The open checkout measures the page wide enough to dock its details.
    await openPage(botProjectPage.search);
    await expect.element(docked).toBeVisible();
    await openPage(search);
    await expect.element(docked).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Toggle thread details panel" }).click();
    await expect.element(locked).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(locked).not.toBeInTheDocument();
  }
});

// The laptop has the same project and the only ready provider, which an ordinary thread moves to.
it("keeps Bot scope across command palette, archive Undo, thread groups, and pre-menu settle moves", async () => {
  await using stack = new AsyncDisposableStack();
  const thread = threadWithHistory("bot-flow", 1);
  const { app, sidebar, studioRoot, laptopHasCheckout } = await openBotProject(stack, {
    threads: [thread, { ...second, group: { id: "release", name: "Release" } }],
    settings: { botsEnabled: true, threadGroupsEnabled: true },
    laptopThreads: false,
    providers: [],
    laptopProviders: [CODEX_PROVIDER],
    acceptCommands: true,
  });
  await act(() => appAtomRegistry.set(laptopHasCheckout, true));
  await expect.element(sidebar.getByText(thread.title)).toBeVisible();

  // Archive opens a replacement draft on studio with scope, and Undo returns to the thread with scope.
  await sidebar.getByText(thread.title).click({ button: "right" });
  const archive = page.getByRole("menuitem", { name: /^Archive/ });
  await expect.element(archive).toBeVisible();
  await archive.click();
  await expectPlace(app.router, botDraft);
  await sidebar.getByRole("button", { name: /undo$/i }).click();
  await expectPlace(app.router, {
    at: `/${ENVIRONMENT_ID}/${thread.id}`,
    search: { scope: projectKey },
  });

  // Command palette keeps New thread on studio with scope instead of jumping to the laptop.
  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("option", { name: /^New thread in render/ }).click();
  await expectPlace(app.router, botDraft);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  // Clicking another thread preserves scope.
  const secondThread = { at: `/${ENVIRONMENT_ID}/${second.id}`, search: { scope: projectKey } };
  await sidebar.getByText(second.title).click();
  await expectPlace(app.router, secondThread);

  // Its group starts a draft on studio, and nothing once the folder moves while the menu is open.
  const groupActions = sidebar.getByRole("button", { name: "Group actions for Release" });
  const newThreadInGroup = page.getByRole("menuitem", { name: "New thread in group" });
  await groupActions.click();
  await newThreadInGroup.click();
  await expectPlace(app.router, botDraft);
  await sidebar.getByText(second.title).click();
  await expectPlace(app.router, secondThread);
  await groupActions.click();
  await expect.element(newThreadInGroup).toBeVisible();
  await act(() => appAtomRegistry.set(studioRoot, "/workspace/moved"));
  await newThreadInGroup.click();
  await expect.element(newThreadInGroup).not.toBeInTheDocument();
  await expectPlace(app.router, secondThread);
  await act(() => appAtomRegistry.set(studioRoot, "/workspace/render"));

  // Moving the folder while the thread menu is open locks Settle.
  await sidebar.getByText(second.title).click({ button: "right" });
  const settle = page.getByRole("menuitem", { name: /^Settle/ });
  await expect.element(settle).toBeVisible();
  await act(() => appAtomRegistry.set(studioRoot, "/workspace/replacement"));
  await settle.click();
  await expectPlace(app.router, botProjectPage);
});
