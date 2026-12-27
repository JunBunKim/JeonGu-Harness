import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { CapturedBotCheckout } from "../components/jeongu/botCheckout";
import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import type { Project } from "../types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  search: {} as { readonly scope?: string },
  project: null as Project | null,
  drafts: [] as unknown[],
  completed: deferred<void>(),
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
vi.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: vi.fn(),
  ungrouped: vi.fn(),
  useSetThreadGroups: () => vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("../threadPopoutActions", () => ({ popOutThread: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    navigate: async () => recordEffect("project-settings"),
    state: { location: { search: state.search } },
  }),
}));
vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
vi.mock("../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    lineage: { relationshipToParent: null },
    runtime: null,
    latestRun: state.latestRun,
  }),
  readProjects: () => [state.project],
  readProject: () => state.project,
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  canMoveThreadWorkspace: ({ environmentId }: { environmentId: string }) =>
    state.granted.has(environmentId),
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/environments")>()),
  usePrimaryEnvironmentId: () => "primary",
}));
vi.mock("../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/threads")>();
  return {
    ...actual,
    threadEnvironment: { ...actual.threadEnvironment, updateMetadata: "metadata" },
  };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    recordEffect("metadata");
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async (projectRef: object, options: { readonly scope?: string }) => {
    state.drafts.push({ ...projectRef, scope: options.scope });
  },
}));
vi.mock("./useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    useClientSettings: (select: (settings: unknown) => unknown) =>
      select({
        ...DEFAULT_CLIENT_SETTINGS,
        confirmThreadDelete: true,
        confirmThreadArchive: true,
      }),
    getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  };
});
vi.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));

import { botsAvailabilityAtom } from "../components/jeongu/useBotsEnabled";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { environmentSummaries } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { useThreadActionMenu } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

const projectKey = "github.com/acme/render";
const project: Project = {
  id: ProjectId.make("project"),
  environmentId: target.environmentId,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: {
    canonicalKey: projectKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${projectKey}.git`,
    },
  },
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

/** Opens the thread's address under `scope` on its connected computer, with bots on. */
function openInScope(scope: string | undefined) {
  const stack = new DisposableStack();
  state.granted.add("secondary");
  state.search = scope === undefined ? {} : { scope };
  const answer = (atom: Atom.Atom<unknown>, value: () => unknown) => {
    const read = vi.spyOn(atom, "read").mockImplementation(value);
    appAtomRegistry.refresh(atom);
    stack.defer(() => {
      read.mockRestore();
      appAtomRegistry.refresh(atom);
    });
  };
  answer(botsAvailabilityAtom, () => "on");
  answer(environmentSummaries.connectedEnvironmentIdsAtom, () => [target.environmentId]);
  answer(environmentProjects.projectsAtom, () => [state.project]);
  return stack;
}

/** Replaces the thread's folder in place, as a menu or dialog that is already open would miss. */
function moveFolder() {
  state.project = { ...project, workspaceRoot: "/workspace/replacement" };
  appAtomRegistry.refresh(environmentProjects.projectsAtom);
}

beforeEach(() => {
  state.granted = new Set(["primary"]);
  state.search = {};
  state.project = project;
  state.drafts = [];
  state.effects = [];
  state.latestRun = null;
  state.completed = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it.each(["delete"] as const)("%s rechecks after the native menu closes", async (action) => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve(action);
    await state.completed.promise;
    expect(state.effects).toEqual([]);
  });
});

describe("thread menu New thread on branch", () => {
  const draft = { environmentId: target.environmentId, projectId: project.id };
  it.each([
    { from: "the ordinary app", scope: undefined, opens: [{ ...draft, scope: undefined }] },
    { from: "its Bot project", scope: projectKey, opens: [{ ...draft, scope: projectKey }] },
    { from: "its Bot project once its folder moved", scope: projectKey, moves: true, opens: [] },
    { from: "another Bot project's address", scope: "github.com/acme/other", opens: [] },
  ])("from $from stays on that checkout or opens nothing", async ({ scope, moves, opens }) => {
    using _scope = openInScope(scope);
    const menu = createMenu().readMenu()!;
    if (moves) moveFolder();
    await menu.run("new-thread-on-branch");
    expect(state.drafts).toEqual(opens);
  });
});

describe("thread menu in a Bot project", () => {
  it.each(["settle", "snooze:custom"] as const)(
    "%s keeps the folder the menu opened on when it moves meanwhile",
    async (action) => {
      using stack = openInScope(projectKey);
      const checkouts: Array<CapturedBotCheckout | null | undefined> = [];
      stack.defer(registerSettleAndAdvance((_ref, checkout) => void checkouts.push(checkout)));
      stack.defer(
        registerSnoozeAndAdvance((_ref, _choice, checkout) => void checkouts.push(checkout)),
      );
      const menu = createMenu().readMenu()!;
      moveFolder();
      await menu.run(action);
      expect(checkouts.map((checkout) => checkout?.page.search)).toEqual([
        { env: target.environmentId, root: project.workspaceRoot },
      ]);
    },
  );
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});
