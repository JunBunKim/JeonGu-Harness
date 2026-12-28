import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import {
  DraftId,
  finalizePromotedDraftThreadByRef,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { persistClientSettingsPatch } from "~/hooks/useSettings";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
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

it("moves a Bot project's draft to the project it is given, with the address following it", async () => {
  const otherId = ProjectId.make("project-other");
  const scratchId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: otherId, title: "other" },
      olderRecord("other"),
      { id: scratchId, title: "scratch" },
    ],
    scratchWorkspaceRoot: "/workspace/scratch",
    settings: { botsEnabled: true },
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchId }),
  );
  const draftId = DraftId.make("draft-bot-scope-move");
  drafts().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    environmentSelection: "auto",
  });
  drafts().setPrompt(draftId, "Keep this text");
  await using app = await openApp(`/draft/${draftId}?scope=${encodeURIComponent(renderScope)}`);

  const openDraftId = () => DraftId.make(app.router.state.location.pathname.split("/").at(-1)!);
  const expectDraft = (projectId: ProjectId, search: object) =>
    vi.waitFor(() => {
      expect(app.router.state.location.search).toEqual(search);
      expect(drafts().getDraftSession(openDraftId())).toMatchObject({
        projectId,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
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

  // Bots has no page for work without a project.
  await act(() => drafts().setPrompt(openDraftId(), "No project needed"));
  await page.getByRole("button", { name: "or start without a project" }).click();
  await expectDraft(scratchId, {});
});

it("keeps a sent draft's thread in the open Bot project only when the thread is that project's", async () => {
  const [here, elsewhere, unlisted] = ["sent-here", "sent-elsewhere", "sent-unlisted"].map((name) =>
    threadWithHistory(name, 1),
  ) as [FakeThread, FakeThread, FakeThread];
  using _environment = installFakeEnvironment([here, elsewhere], {
    extraProjects: [{ id: ProjectId.make("project-other"), title: "other" }, olderRecord("render")],
    settings: { botsEnabled: true },
  });
  const project = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  await using app = await openApp("/bots");
  for (const [thread, scope, search] of [
    [unlisted, repositoryScope, {}],
    [here, repositoryScope, { scope: repositoryScope }],
    // The choice moved to the draft's own project as soon as the draft opened.
    [elsewhere, otherScope, { scope: repositoryScope }],
  ] as const) {
    const draftId = DraftId.make(`draft-${thread.id}`);
    drafts().setLogicalProjectDraftThreadId(scope, project, draftId, { threadId: thread.id });
    await act(() =>
      app.router.navigate({ to: "/draft/$draftId", params: { draftId }, search: { scope } }),
    );
    await act(() => finalizePromotedDraftThreadByRef(scopeThreadRef(ENVIRONMENT_ID, thread.id)));
    await vi.waitFor(() => {
      const { pathname, search: opened } = app.router.state.location;
      expect({ pathname, search: opened }).toEqual({
        pathname: `/${ENVIRONMENT_ID}/${thread.id}`,
        search,
      });
    });
  }
});

it("keeps ordinary threads in the project chosen on the bar, which follows the open thread", async () => {
  const [otherId, emptyId] = [ProjectId.make("project-other"), ProjectId.make("project-empty")];
  const here = threadWithHistory("bar-here", 1);
  const elsewhere = { ...threadWithHistory("bar-elsewhere", 1), projectId: otherId };
  using _environment = installFakeEnvironment([here, elsewhere], {
    extraProjects: [
      { id: otherId, title: "other" },
      { id: emptyId, title: "empty" },
    ],
  });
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

  // With every thread shown, opening one chooses no project. Bots are off, so nothing of theirs is.
  await expect.element(tile("Every thread")).toHaveAttribute("aria-current", "page");
  expect(bar.getByRole("link").elements()).toHaveLength(0);
  await open(elsewhere);
  await expectOpen(elsewhere, {});
  const savedFilter = [otherScope];
  await act(() => useUiStateStore.setState({ sidebarProjectScopeKeys: savedFilter }));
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
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toBe(savedFilter);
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

  await act(() => app.router.history.back());
  await expectOpen(elsewhere, { scope: otherScope });
  await expect.element(row(here)).not.toBeInTheDocument();
  await act(() => persistClientSettingsPatch({ sidebarProjectBarEnabled: false }));
  await expect.element(bar).not.toBeInTheDocument();
  await expectOpen(elsewhere, { scope: otherScope });
});
