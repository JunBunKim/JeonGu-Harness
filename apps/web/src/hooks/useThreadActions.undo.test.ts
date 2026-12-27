import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadActions } from "./useThreadActions";
import { botsAvailabilityAtom } from "../components/jeongu/useBotsEnabled";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { environmentServerConfigsAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { useThreadUndoNotice } from "./showThreadUndoNotice";
import { announce } from "../lib/announce";
import type { Project } from "../types";

const commands = vi.hoisted(() => ({
  pin: vi.fn(),
  unpin: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  delete: vi.fn(),
  settle: vi.fn(),
  unsettle: vi.fn(),
  snooze: vi.fn(),
  unsnooze: vi.fn(),
  reorderActive: vi.fn(),
}));
const router = vi.hoisted(() => {
  const listeners = new Set<(event: { action: { type: string } }) => void>();
  return {
    navigate: vi.fn(async () => {}),
    state: {
      location: { href: "/", search: {} as Record<string, string> },
      matches: [{ params: {} as Record<string, string> }],
    },
    history: {
      listeners,
      subscribe: (listener: (event: { action: { type: string } }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
const queryRunner = vi.hoisted(() => vi.fn());
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => queryRunner }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
vi.mock("./useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  return { useClientSettings: () => false, getClientSettings: () => DEFAULT_CLIENT_SETTINGS };
});
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => {
    router.state.location.href = "/draft/project";
  },
}));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../lib/composerDraftUploads", () => ({ releaseComposerDraftUploads: vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: vi.fn(),
  readArchivedThreadShell: () => null,
  readArchivedThreadShells: () => [],
  readArchivedProject: () => null,
  readArchivedProjects: () => [],
}));
const threadShell = vi.hoisted(() => ({
  id: "thread",
  title: "Thread",
  pinOrderKey: "a0" as string | null,
  pinnedAt: null as string | null,
  activeOrderKey: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  worktreePath: null as string | null,
  lineage: { sideChat: false, relationshipToParent: null, parentThreadId: null },
  projectId: "project",
  environmentId: "undo-env",
  session: null,
}));
const extraThreadShells = vi.hoisted(
  () =>
    new Map<
      string,
      typeof threadShell & { readonly createdAt?: string; readonly updatedAt?: string }
    >(),
);
// Archived rows have no loaded shell, so deleting one takes the unresolved path.
const shellLoaded = vi.hoisted(() => ({ current: true }));
const waitForThreadShell = vi.hoisted(() => vi.fn(async (_ref: unknown) => true));
const projectRecord = vi.hoisted(() => ({ current: null as Project | null }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentThreadRefs: () => [
    { environmentId: target.environmentId, threadId: target.threadId },
    ...[...extraThreadShells.keys()].map((id) => ({
      environmentId: target.environmentId,
      threadId: ThreadId.make(id),
    })),
  ],
  readProject: () => projectRecord.current,
  readThreadShell: (ref?: { readonly threadId?: string }) => {
    if (ref?.threadId && extraThreadShells.has(ref.threadId)) {
      return extraThreadShells.get(ref.threadId)!;
    }
    return shellLoaded.current ? threadShell : null;
  },
  waitForThreadShell,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    switch (command) {
      case threadEnvironment.pin:
        return commands.pin;
      case threadEnvironment.unpin:
        return commands.unpin;
      case threadEnvironment.archive:
        return commands.archive;
      case threadEnvironment.unarchive:
        return commands.unarchive;
      case threadEnvironment.delete:
        return commands.delete;
      case threadEnvironment.settle:
        return commands.settle;
      case threadEnvironment.unsettle:
        return commands.unsettle;
      case threadEnvironment.snooze:
        return commands.snooze;
      case threadEnvironment.unsnooze:
        return commands.unsnooze;
      case threadEnvironment.reorderActive:
        return commands.reorderActive;
      default:
        return vi.fn();
    }
  },
}));

const target = {
  environmentId: EnvironmentId.make("undo-env"),
  threadId: ThreadId.make("thread"),
};
const projectKey = "github.com/acme/render";
const botProjectPage = {
  to: "/bots/$projectKey",
  params: { projectKey },
  search: { env: target.environmentId, root: "/workspace/render" },
};
/** The target thread's project, in the group `canonicalKey`. */
const projectOf = (canonicalKey: string): Project => ({
  id: ProjectId.make("project"),
  environmentId: target.environmentId,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${canonicalKey}.git`,
    },
  },
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
});

/** Opens the target thread under `?scope=projectKey` on a connected computer holding `projects`. */
function openInBotProject(projects: Project[]) {
  const stack = new DisposableStack();
  projectRecord.current = projects[0]!;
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
  answer(environmentProjects.projectsAtom, () => [...projects]);
  answer(
    environmentServerConfigsAtom,
    () => new Map([[target.environmentId, { shellThreadFamilies: true }]]),
  );
  router.state.location.href = `/undo-env/thread?scope=${encodeURIComponent(projectKey)}`;
  router.state.location.search = { scope: projectKey };
  router.state.matches[0]!.params = {
    environmentId: target.environmentId,
    threadId: target.threadId,
  };
  return stack;
}

function currentUndo() {
  const notice = useThreadUndoNotice.getState().notice;
  expect(notice).not.toBeNull();
  return notice!.undo;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const command of Object.values(commands)) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  router.navigate.mockClear();
  queryRunner.mockReset();
  extraThreadShells.clear();
  router.state.location.href = "/";
  router.state.location.search = {};
  router.state.matches[0]!.params = {};
  projectRecord.current = null;
  threadShell.pinOrderKey = "a0";
  threadShell.pinnedAt = null;
  threadShell.activeOrderKey = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  threadShell.worktreePath = null;
  shellLoaded.current = true;
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("unpin Undo", () => {
  it("restores the original snooze after restoring the pin", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2030-01-01T09:00:00.000Z";
    await useThreadActions().unpinThread(target);
    vi.mocked(announce).mockClear();
    await currentUndo()();
    expect(announce).not.toHaveBeenCalledWith("Pinned 1 thread");
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: threadShell.snoozedUntil },
    });
    expect(commands.pin.mock.invocationCallOrder[0]).toBeLessThan(
      commands.snooze.mock.invocationCallOrder[0]!,
    );
  });
});

describe("archive Undo", () => {
  it.each([
    { name: "returns to the thread when archiving left it", leaves: false, listed: true },
    // Outside a Bot project the thread's own route resolves one the shell has not listed.
    {
      name: "returns to the thread even when the shell never lists it",
      leaves: false,
      listed: false,
    },
  ])("unarchives and $name", async ({ leaves, listed }) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    const actions = useThreadActions();
    await actions.archiveThread(target);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
    expect(add).not.toHaveBeenCalled();
    // The unarchive reply arrives before the shell stream lists the thread again.
    let listThread!: () => void;
    waitForThreadShell.mockReturnValueOnce(
      new Promise((resolve) => {
        listThread = () => resolve(listed);
      }),
    );
    const undone = currentUndo()();
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    expect(router.navigate).not.toHaveBeenCalled();
    if (leaves) router.state.location.href = "/settings";
    listThread();
    await undone;
    if (leaves) {
      expect(router.navigate).not.toHaveBeenCalled();
    } else {
      expect(router.navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/$environmentId/$threadId",
          params: { environmentId: target.environmentId, threadId: target.threadId },
        }),
      );
    }
  });

  it("locks to the Bot project page when the unarchived thread shell never confirms", async () => {
    using _bot = openInBotProject([projectOf(projectKey)]);
    await useThreadActions().archiveThread(target);
    router.navigate.mockClear();
    waitForThreadShell.mockResolvedValueOnce(false);
    await currentUndo()();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(botProjectPage);
  });
});

describe("archive navigation", () => {
  it.each([{ type: "REPLACE", destination: "/", expected: "/draft/project" }])(
    "ends at $expected after a $type to $destination while archiving",
    async (route) => {
      router.state.location.href = "/undo-env/thread";
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      let finishArchive!: () => void;
      commands.archive.mockReturnValue(
        new Promise((resolve) => {
          finishArchive = () => resolve({ _tag: "Success", value: undefined });
        }),
      );
      const archived = useThreadActions().archiveThread(target);
      router.state.location.href = route.destination;
      for (const listener of router.history.listeners) listener({ action: { type: route.type } });
      finishArchive();
      expect((await archived)._tag).toBe("Success");
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
      expect(router.state.location.href).toBe(route.expected);
    },
  );

  it("never opens a draft of another project's checkout under the open Bot project", async () => {
    using _bot = openInBotProject([projectOf("github.com/acme/other")]);
    const openedAt = router.state.location.href;
    expect((await useThreadActions().archiveThread(target))._tag).toBe("Success");
    expect(router.state.location.href).toBe(openedAt);
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(botProjectPage);
  });
});

describe("delete navigation", () => {
  it.each([{ type: "REPLACE", by: "the app's missing-thread redirect", fallsBack: true }])(
    "falls back: $fallsBack after $by while deleting",
    async ({ type, fallsBack }) => {
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      commands.delete.mockImplementation(async () => {
        for (const listener of router.history.listeners) listener({ action: { type } });
        return { _tag: "Success", value: undefined };
      });
      expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
      expect(router.navigate).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
      expect(router.history.listeners.size).toBe(0);
    },
  );

  it("locks to the original Bot checkout when the folder moves during pre-delete awaits", async () => {
    const projects = [projectOf(projectKey)];
    using _bot = openInBotProject(projects);
    threadShell.worktreePath = "/workspace/wt-thread";
    extraThreadShells.set("fallback", {
      ...threadShell,
      id: "fallback",
      title: "Fallback",
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    queryRunner
      .mockImplementationOnce(async () => {
        const replaced = { ...projects[0]!, workspaceRoot: "/workspace/replacement" };
        projectRecord.current = replaced;
        projects.splice(0, projects.length, replaced);
        appAtomRegistry.refresh(environmentProjects.projectsAtom);
        return AsyncResult.success({ threads: [] });
      })
      .mockImplementationOnce(async () =>
        AsyncResult.success({ threadIds: [target.threadId, ThreadId.make("other-occupant")] }),
      );

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith({ ...botProjectPage, replace: true });
  });
});

describe("settle and snooze Undo", () => {
  it("re-pins and re-snoozes a thread that settling had cleared", async () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });

  // regression: #12972 the sidebar undo notice must reverse a snooze
  it("wakes the thread from the snooze notice", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.snoozeThread(target, "2100-01-01T00:00:00.000Z");
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  });
});

describe("Undo of a snooze that replaced an earlier wake time", () => {
  const earlierWake = "2100-01-08T00:00:00.000Z";
  const newWake = "2100-01-01T00:00:00.000Z";

  it("restores it, and wakes the selected thread that had none", async () => {
    const awake = { ...target, threadId: ThreadId.make("awake") };
    const { snoozeThread } = useThreadActions();
    threadShell.snoozedUntil = earlierWake;
    await snoozeThread(target, newWake);
    threadShell.snoozedUntil = null;
    await snoozeThread(awake, newWake);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 2 });

    commands.snooze.mockClear();
    await currentUndo()();
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: earlierWake },
    });
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: awake.environmentId,
      input: { threadId: awake.threadId, reason: "user" },
    });
  });

  it("wakes the thread when the server says the earlier time has passed", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.snoozedUntil = earlierWake;
    await useThreadActions().snoozeThread(target, newWake);
    commands.snooze.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new Error(`Thread thread snooze wake time ${earlierWake} is not in the future.`),
        ),
      ),
    );
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
    expect(add).not.toHaveBeenCalled();
  });
});
