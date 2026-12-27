import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
import { environmentThreadShells } from "~/state/threads";
import { useUiStateStore } from "~/uiStateStore";
import {
  answerRpc,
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
  const movedSecondThread = Atom.make(false).pipe(Atom.keepAlive);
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
    const secondMoved = get(movedSecondThread);
    if (!snapshot) return snapshot;
    const baseProjects = snapshot.projects.map((project) => ({
      ...project,
      workspaceRoot,
      repositoryIdentity,
    }));
    const otherProjectId = ProjectId.make("other-project");
    return {
      ...snapshot,
      projects:
        secondMoved && baseProjects[0]
          ? [
              ...baseProjects,
              {
                ...baseProjects[0],
                id: otherProjectId,
                title: "other",
                workspaceRoot: "/workspace/other",
                repositoryIdentity: null,
              },
            ]
          : baseProjects,
      threads: secondMoved
        ? snapshot.threads.map((thread) =>
            thread.id === second.id ? { ...thread, projectId: otherProjectId } : thread,
          )
        : snapshot.threads,
    };
  });
  replaceRead(
    environmentThreadShells.threadShellAtom({ environmentId: ENVIRONMENT_ID, threadId: second.id }),
    (get, original) => {
      const thread = original(get);
      return thread && get(movedSecondThread)
        ? { ...thread, projectId: ProjectId.make("other-project") }
        : thread;
    },
  );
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
    movedSecondThread,
    studioShell,
    laptopHasCheckout,
    classicScope,
  };
}

it("never moves a Bot project to another computer while its own is away", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar, studioOnline, studioRoot, studioShell, laptopHasCheckout, classicScope } =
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

  // With a checkout on the laptop too, the sidebar stays open but its menu and button keep to studio's.
  const expectMenu = async (enabled: boolean) => {
    await (enabled
      ? expect.element(newThread).toBeEnabled()
      : expect.element(newThread).toBeDisabled());
    await sidebar.getByText("render", { exact: true }).first().click({ button: "right" });
    for (const name of ["New thread", "Copy path"]) {
      const item = expect.element(page.getByRole("menuitem", { name, exact: true }));
      await (enabled ? item.toBeEnabled() : item.toBeDisabled());
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  };
  await act(() => appAtomRegistry.set(laptopHasCheckout, true));
  await expect.element(sidebar.getByText("Laptop thread")).toBeVisible();
  await expectMenu(true);
  // A computer or folder lost while the header context menu is open must still block stale actions.
  const expectStaleMenuRefused = async (loseCheckout: () => void) => {
    await sidebar.getByText("render", { exact: true }).first().click({ button: "right" });
    const staleNewThread = page.getByRole("menuitem", { name: "New thread", exact: true });
    await expect.element(staleNewThread).toBeEnabled();
    await act(loseCheckout);
    await staleNewThread.click();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  };
  await expectStaleMenuRefused(() => appAtomRegistry.set(studioRoot, "/workspace/replacement"));
  await act(() => appAtomRegistry.set(studioRoot, "/workspace/render"));
  await expectStaleMenuRefused(() => appAtomRegistry.set(studioOnline, false));
  await expect.element(offline).not.toBeInTheDocument();
  await expectMenu(false);
  await act(() => appAtomRegistry.set(studioOnline, true));
  // A thread missing from the list names its computer but not its checkout.
  const unlisted = { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("unlisted") };
  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: unlisted,
      search: { scope: projectKey },
    }),
  );
  await expect.element(sidebar.getByText("This checkout is disconnected.")).toBeVisible();
  await expectMenu(false);
});

/** Waits for the address to show `expected`. A draft counts as the computer it starts on. */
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

const botProjectPage = {
  at: `/bots/${encodeURIComponent(projectKey)}`,
  search: { env: ENVIRONMENT_ID, root: "/workspace/render" },
};

// The laptop has the same project and the only ready provider, which an ordinary thread moves to.
async function openTwoCheckouts(stack: AsyncDisposableStack, threads: ReadonlyArray<typeof first>) {
  let onCommand: { readonly type: string; readonly run: () => void } | null = null;
  const opened = await openBotProject(stack, {
    threads,
    laptopThreads: false,
    providers: [],
    laptopProviders: [CODEX_PROVIDER],
    acceptCommands: true,
    holdCommand: ({ type }) => {
      if (onCommand?.type === type) onCommand.run();
      return false;
    },
  });
  await act(() => appAtomRegistry.set(opened.laptopHasCheckout, true));
  const during = (command: string, action: "disconnect" | "move" | "moveSecond") => {
    onCommand = {
      type: command,
      run: () =>
        action === "disconnect"
          ? appAtomRegistry.set(opened.studioOnline, false)
          : action === "move"
            ? appAtomRegistry.set(opened.studioRoot, "/workspace/replacement")
            : appAtomRegistry.set(opened.movedSecondThread, true),
    };
  };
  return {
    ...opened,
    during,
    /**
     * Picks `item` on the open thread. An optional `fault` strikes while its menu is open, or
     * while the command it names answers.
     */
    pick: async (
      item: RegExp,
      fault?: { readonly on: string; readonly action: "disconnect" | "move" | "moveSecond" },
    ) => {
      onCommand = null;
      if (fault) during(fault.on, fault.action);
      await opened.sidebar.getByText(threads[0]!.title).click({ button: "right" });
      const choice = page.getByRole("menuitem", { name: item });
      await expect.element(choice).toBeVisible();
      if (fault?.on === "menu") await act(() => onCommand?.run());
      await choice.click();
    },
  };
}

const botDraft = { at: `draft on ${ENVIRONMENT_ID}`, search: { scope: projectKey } };

// Settled, archived and deleted rows stay that way for the rest of the file, so each case has its own thread.
it.each([
  {
    ends: "in a new thread there",
    threads: [threadWithHistory("settle-connected", 1)],
    expected: botDraft,
  },
  {
    ends: "on the project page once that computer is away",
    threads: [threadWithHistory("settle-away", 1)],
    fault: { on: "thread.settle", action: "disconnect" as const },
    expected: botProjectPage,
  },
  {
    ends: "on the project page when a second thread exists and that computer is away",
    threads: [threadWithHistory("settle-second-away", 1), second],
    fault: { on: "thread.settle", action: "disconnect" as const },
    expected: botProjectPage,
  },
  {
    ends: "on the project page when its folder moved during settle",
    threads: [threadWithHistory("settle-moved", 1)],
    fault: { on: "thread.settle", action: "move" as const },
    expected: botProjectPage,
  },
  {
    ends: "on the project page when its folder moved while the menu was open",
    threads: [threadWithHistory("settle-moved-in-menu", 1), second],
    fault: { on: "menu", action: "move" as const },
    expected: botProjectPage,
  },
  {
    ends: "in a new thread if next moved project",
    threads: [threadWithHistory("settle-candidate-moved", 1), second],
    fault: { on: "thread.settle", action: "moveSecond" as const },
    expected: botDraft,
  },
])("settling a Bot project's thread ends $ends", async ({ threads, fault, expected }) => {
  await using stack = new AsyncDisposableStack();
  const { app, pick } = await openTwoCheckouts(stack, threads);
  await pick(/^Settle/, fault);
  await expectPlace(app.router, expected);
});

it("snoozing a Bot project's thread ends on the project page when its folder moved in the dialog", async () => {
  await using stack = new AsyncDisposableStack();
  const threads = [threadWithHistory("snooze-moved-in-dialog", 1), second];
  const { app, pick, studioRoot } = await openTwoCheckouts(stack, threads);
  await pick(/^Snooze/);
  await page.getByRole("menuitem", { name: "Custom…" }).click();
  const dialog = page.getByRole("dialog", { name: "Custom snooze" });
  await expect.element(dialog).toBeVisible();
  await act(() => appAtomRegistry.set(studioRoot, "/workspace/replacement"));
  await dialog.getByRole("button", { name: "Snooze", exact: true }).click();
  await expectPlace(app.router, botProjectPage);
});

it("the command palette's New thread stays in the open Bot project on its computer", async () => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar } = await openTwoCheckouts(stack, [first]);
  await expect.element(sidebar.getByText(first.title)).toBeVisible();
  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("option", { name: /^New thread in render/ }).click();
  await expectPlace(app.router, botDraft);
});

it.each([
  {
    name: "returns from a new thread there",
    thread: threadWithHistory("archive-connected", 1),
    afterArchive: botDraft,
    afterUndo: (threadId: ThreadId) => ({
      at: `/${ENVIRONMENT_ID}/${threadId}`,
      search: { scope: projectKey },
    }),
  },
  {
    name: "returns from the project page once that computer reconnects",
    thread: threadWithHistory("archive-away", 1),
    archiveFault: { on: "thread.archive", action: "disconnect" as const },
    afterArchive: botProjectPage,
    afterUndo: (threadId: ThreadId) => ({
      at: `/${ENVIRONMENT_ID}/${threadId}`,
      search: { scope: projectKey },
    }),
  },
  {
    name: "locks to the project page when its folder moved during archive",
    thread: threadWithHistory("archive-moved", 1),
    archiveFault: { on: "thread.archive", action: "move" as const },
    afterArchive: botProjectPage,
    afterUndo: null,
  },
  {
    name: "locks to the project page when that computer disconnects during Undo",
    thread: threadWithHistory("archive-undo-away", 1),
    undoFault: { on: "thread.unarchive", action: "disconnect" as const },
    afterArchive: botDraft,
    afterUndo: () => botProjectPage,
  },
  {
    name: "locks to the project page when its folder moved during Undo",
    thread: threadWithHistory("archive-undo-moved", 1),
    undoFault: { on: "thread.unarchive", action: "move" as const },
    afterArchive: botDraft,
    afterUndo: () => botProjectPage,
  },
])("Undo of an archive in a Bot project $name", async (scenario) => {
  await using stack = new AsyncDisposableStack();
  const { app, sidebar, studioOnline, during, pick } = await openTwoCheckouts(stack, [
    scenario.thread,
  ]);
  await pick(/^Archive/, scenario.archiveFault);
  await expectPlace(app.router, scenario.afterArchive);
  if (scenario.afterUndo === null) return;

  await act(() => appAtomRegistry.set(studioOnline, true));
  if (scenario.undoFault) during(scenario.undoFault.on, scenario.undoFault.action);
  await sidebar.getByRole("button", { name: /undo$/i }).click();
  await expectPlace(app.router, scenario.afterUndo(scenario.thread.id));
});

it.each([
  {
    name: "another thread",
    threads: [threadWithHistory("delete-first", 1), second],
    expected: { at: `/${ENVIRONMENT_ID}/${second.id}`, search: { scope: projectKey } },
  },
  {
    name: "the project page when another thread exists and its computer is away",
    threads: [threadWithHistory("delete-second-away", 1), second],
    fault: { on: "thread.delete", action: "disconnect" as const },
    expected: botProjectPage,
  },
  {
    name: "the project page if moved before Confirm",
    threads: [threadWithHistory("delete-moved-confirm", 1), second],
    moveBeforeConfirm: true,
    expected: botProjectPage,
  },
  {
    name: "the project page",
    threads: [threadWithHistory("delete-only", 1)],
    expected: botProjectPage,
  },
])(
  "deleting in a Bot project falls back to $name in its scope",
  async ({ threads, fault, moveBeforeConfirm, expected }) => {
    await using stack = new AsyncDisposableStack();
    // A delete first asks which agent sessions to stop.
    stack.use(
      answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
        Effect.succeed({ providerSessions: [] }),
      ),
    );
    const { app, pick, studioRoot } = await openTwoCheckouts(stack, threads);
    await pick(/^Delete/, fault);
    const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Confirm" });
    await expect.element(confirm).toBeVisible();
    if (moveBeforeConfirm) {
      await act(() => appAtomRegistry.set(studioRoot, "/workspace/replacement"));
    }
    await confirm.click();
    await expectPlace(app.router, expected);
  },
);
