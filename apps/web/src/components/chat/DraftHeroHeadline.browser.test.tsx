import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { persistClientSettingsPatch } from "~/hooks/useSettings";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  olderSettledPage,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { act } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("starting without a project moves focus to the newly mounted No project trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  await using _app = await openApp(`/draft/${emptyDraft}`);

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  startScratchButton.element().focus();
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
  await expect.element(page.getByRole("combobox", { name: "No project" })).toHaveFocus();
});

it("lays a right-to-left project name out right to left in the project tooltip", async () => {
  const rtlProjectId = ProjectId.make("project-rtl");
  const projectTitle = "مشروع لوحة التحكم الرئيسية (النسخة 2)";
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: rtlProjectId, title: projectTitle }],
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  await using _app = await openApp(`/draft/${draftId}`);

  const trigger = page.getByRole("combobox", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});

const renderScope = `${ENVIRONMENT_ID}:/workspace/render`;
const otherScope = `${ENVIRONMENT_ID}:/workspace/other`;
const repositoryScope = "github.com/acme/site";
/** An older record of the folder `title` names. Only it knows the repository, so it names the group. */
const olderRecord = (title: string) => ({
  id: ProjectId.make(`project-older-${title}`),
  title: "older record",
  workspaceRoot: `/workspace/${title}`,
  updatedAt: "2026-01-01T00:00:00.000Z",
  repositoryIdentity: {
    canonicalKey: repositoryScope,
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: `https://${repositoryScope}.git`,
    },
  },
});
const drafts = () => useComposerDraftStore.getState();

it("moves a draft to the project it is given, which the bar then chooses", async () => {
  const otherId = ProjectId.make("project-other");
  const scratchId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: otherId, title: "other" },
      olderRecord("other"),
      { id: scratchId, title: "scratch" },
    ],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchId }),
  );
  const draftId = DraftId.make("draft-bar-move");
  drafts().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  drafts().setPrompt(draftId, "Keep this text");
  await page.viewport(1400, 900);
  await using app = await openApp(`/draft/${draftId}?scope=${encodeURIComponent(renderScope)}`);

  const openDraftId = () => DraftId.make(app.router.state.location.pathname.split("/").at(-1)!);
  const expectDraft = (projectId: ProjectId, search: object) =>
    vi.waitFor(() => {
      expect(app.router.state.location.search).toEqual(search);
      expect(drafts().getDraftSession(openDraftId())?.projectId).toBe(projectId);
    });
  const pick = async (from: string, to: string) => {
    await page.getByRole("combobox", { name: from, exact: true }).click();
    await page.getByRole("option", { name: to }).click();
  };

  await pick("render", "other");
  await expectDraft(otherId, { scope: repositoryScope });
  expect(drafts().getDraftSession(draftId)?.logicalProjectKey).toBe(repositoryScope);
  expect(openDraftId()).toBe(draftId);

  // An empty draft stays behind, and the other project's own draft opens instead.
  await act(() => drafts().setPrompt(draftId, ""));
  await pick("other", "render");
  await expectDraft(PROJECT_ID, { scope: renderScope });
  expect(openDraftId()).not.toBe(draftId);

  // The bar has no tile for work without a project.
  await act(() => drafts().setPrompt(openDraftId(), "No project needed"));
  await page.getByRole("button", { name: "or start without a project" }).click();
  await expectDraft(scratchId, {});

  // Addresses of the pages bots had open the home page, which starts a draft.
  for (const href of ["/bots", "/bots/setup", `/bots/${encodeURIComponent(renderScope)}?bot=a`]) {
    await act(() => app.router.navigate({ href }));
    await vi.waitFor(() => {
      expect(app.router.state.location.pathname).toMatch(/^\/(draft\/.+)?$/);
      expect(app.router.state.location.search).toEqual({});
    });
  }
});

it("keeps ordinary threads in the project chosen on the bar, which follows the open thread", async () => {
  const [otherId, emptyId] = [ProjectId.make("project-other"), ProjectId.make("project-empty")];
  const here = threadWithHistory("bar-here", 1);
  const elsewhere = { ...threadWithHistory("bar-elsewhere", 1), projectId: otherId };
  const oldId = ProjectId.make("project-old");
  const old = { ...threadWithHistory("bar-old", 1), projectId: oldId, olderSettled: true } as const;
  using _environment = installFakeEnvironment([here, elsewhere, old], {
    extraProjects: [
      { id: otherId, title: "other" },
      { id: emptyId, title: "empty" },
      { id: oldId, title: "old" },
    ],
  });
  const answer = Promise.withResolvers<void>();
  const asked: unknown[] = [];
  using _older = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
    (input: { readonly projectIds?: ReadonlyArray<ProjectId> }) => {
      asked.push(input.projectIds);
      return Effect.promise(() => answer.promise).pipe(Effect.map(() => olderSettledPage(input)));
    },
  );
  const ui = useUiStateStore.getState();
  using stack = new DisposableStack();
  stack.defer(() => useUiStateStore.setState(ui, true));
  await page.viewport(1400, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const bar = page.getByRole("navigation", { name: "Workspace scope" });
  const tile = (name: string) => bar.getByRole("button", { name: new RegExp(`^${name}`) });
  const row = (thread: FakeThread) =>
    page.getByRole("navigation", { name: "Threads", exact: true }).getByText(thread.title);
  const open = (thread: FakeThread) =>
    act(() =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
  const expectOpen = (thread: FakeThread, search: object) =>
    vi.waitFor(() => {
      const { pathname, search: opened } = app.router.state.location;
      expect({ pathname, search: opened }).toEqual({
        pathname: `/${ENVIRONMENT_ID}/${thread.id}`,
        search,
      });
    });

  // With every thread shown, opening one chooses no project.
  await expect.element(tile("Every thread")).toHaveAttribute("aria-current", "page");
  await open(elsewhere);
  await expectOpen(elsewhere, {});
  await act(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [otherScope] }));
  await expect.element(row(here)).not.toBeInTheDocument();

  await tile("render").click();
  await expectOpen(here, { scope: renderScope });
  await expect.element(row(here)).toBeInTheDocument();
  await expect.element(row(elsewhere)).not.toBeInTheDocument();

  // The open thread stays, and the user's own filter is back even though it hides that thread.
  await tile("Every thread").click();
  await expectOpen(here, {});
  await expect.element(row(elsewhere)).toBeInTheDocument();
  await expect.element(row(here)).not.toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([otherScope]);
  await tile("render").click();
  await expectOpen(here, { scope: renderScope });

  // From the palette, a link or a notification, whose addresses name no project.
  await open(elsewhere);
  await expectOpen(elsewhere, { scope: otherScope });
  await expect.element(tile("other")).toHaveAttribute("aria-current", "page");
  await act(() => app.router.history.back());
  await expectOpen(here, { scope: renderScope });
  await act(() => app.router.history.forward());
  await expectOpen(elsewhere, { scope: otherScope });

  await tile("empty").click();
  await vi.waitFor(() => {
    const { pathname, search } = app.router.state.location;
    expect(search).toEqual({ scope: `${ENVIRONMENT_ID}:/workspace/empty` });
    const draftId = DraftId.make(pathname.split("/").at(-1)!);
    expect(drafts().getDraftSession(draftId)?.projectId).toBe(emptyId);
  });
  expect(asked).toEqual([]);

  // Its only thread is an old settled one, which the thread list leaves out until asked.
  const { pathname: draftPath } = app.router.state.location;
  await tile("old").click();
  await vi.waitFor(() =>
    expect({ asked, pathname: app.router.state.location.pathname }).toEqual({
      asked: [[oldId]],
      pathname: draftPath,
    }),
  );
  answer.resolve();
  await expectOpen(old, { scope: `${ENVIRONMENT_ID}:/workspace/old` });

  await open(elsewhere);
  await expectOpen(elsewhere, { scope: otherScope });
  await expect.element(row(here)).not.toBeInTheDocument();
  await act(() => persistClientSettingsPatch({ sidebarProjectBarEnabled: false }));
  await expect.element(bar).not.toBeInTheDocument();
  await expectOpen(elsewhere, { scope: otherScope });
});

it("opens the thread last used in the project clicked on the bar, and the most recent one once that is gone", async () => {
  const otherId = ProjectId.make("project-other");
  const here = threadWithHistory("last-here", 1);
  const newer = { ...threadWithHistory("last-newer", 1), projectId: otherId };
  // Settled long ago, so the thread list leaves it out.
  const used = {
    ...threadWithHistory("last-used", 1),
    projectId: otherId,
    olderSettled: true,
  } as const;
  const extraProjects = [{ id: otherId, title: "other" }];
  let asked = 0;
  using _older = answerRpc(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, () => {
    asked += 1;
    return Effect.succeed(olderSettledPage({}));
  });
  await page.viewport(1400, 900);
  const clickOther = async (threads: ReadonlyArray<FakeThread>, startAt: FakeThread) => {
    using _environment = installFakeEnvironment(threads, { extraProjects });
    await using app = await openApp(`/${ENVIRONMENT_ID}/${startAt.id}`);
    const bar = page.getByRole("navigation", { name: "Workspace scope" });
    const openedTitle = page.getByRole("main").getByText(startAt.title).first();
    await expect.element(openedTitle).toBeVisible();
    if (startAt !== here) {
      await bar.getByRole("button", { name: "render", exact: true }).click();
      await vi.waitFor(() =>
        expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${here.id}`),
      );
    }
    await bar.getByRole("button", { name: "other", exact: true }).click();
    await vi.waitFor(() => expect(app.router.state.location.search).toEqual({ scope: otherScope }));
    return app.router.state.location.pathname;
  };

  expect(await clickOther([here, newer, used], used)).toBe(`/${ENVIRONMENT_ID}/${used.id}`);
  // Also after the app was closed.
  expect(await clickOther([here, newer, used], here)).toBe(`/${ENVIRONMENT_ID}/${used.id}`);
  // Without it, a listed thread opens and the server is not asked for older ones.
  const older = {
    ...threadWithHistory("last-older", 1),
    projectId: otherId,
    olderSettled: true,
  } as const;
  expect(await clickOther([here, newer, older], here)).toBe(`/${ENVIRONMENT_ID}/${newer.id}`);
  expect(asked).toBe(0);

  // The app starts on a blank draft, which is not a thread used there. One with text stays open.
  const draftId = DraftId.make("draft-last-used");
  for (const [prompt, opened] of [
    ["", `/${ENVIRONMENT_ID}/${newer.id}`],
    ["Keep this text", `/draft/${draftId}`],
  ] as const) {
    using _environment = installFakeEnvironment([here, newer], { extraProjects });
    drafts().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, otherId), draftId);
    drafts().setPrompt(draftId, prompt);
    await using app = await openApp(`/draft/${draftId}`);
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();
    await page
      .getByRole("navigation", { name: "Workspace scope" })
      .getByRole("button", { name: "other", exact: true })
      .click();
    await vi.waitFor(() => {
      const { pathname, search } = app.router.state.location;
      expect({ pathname, search }).toEqual({ pathname: opened, search: { scope: otherScope } });
    });
  }
});
