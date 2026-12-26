import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as newThread from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { useUiStateStore } from "../uiStateStore";
import * as Atom from "effect/reactivity/Atom";
import type { Project } from "../types";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function routerAt(
  pathname: string,
  search: Record<string, string> = {},
  params: Record<string, string> = {},
) {
  return {
    state: { location: { pathname, search }, matches: [{ params }] },
  } as unknown as AnyRouter;
}

describe("new thread commands", () => {
  it.each([
    { mode: "normal", count: 2, command: "chat.new", picker: true },
    { mode: "boring", count: 1, command: "chat.new", picker: false },
    { mode: "boring", count: 2, command: "chat.newLocal", picker: false },
  ] as const)("$mode sidebar, $count projects, $command: picker=$picker", (scenario) => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")].slice(0, scenario.count));
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    using storedProject = vi.spyOn(storage, "getLocalStorageItem").mockReturnValue("local:active");
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    using startLocal = vi.spyOn(threadActions, "startNewThreadFromContext").mockResolvedValue(true);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = routerAt("/");
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    storedProject.mockReturnValue("local:idle");
    commands[scenario.command]!(event);

    if (scenario.picker) {
      expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
      expect(startLocal).not.toHaveBeenCalled();
    } else {
      expect(openPicker).not.toHaveBeenCalled();
      expect(startLocal).toHaveBeenCalledOnce();
      expect(startLocal.mock.calls[0]![0].defaultProjectRef).toEqual({
        environmentId: "local",
        projectId: scenario.count === 1 ? "active" : "idle",
      });
    }
  });

  it("starts in the project the sidebar is filtered to without opening the picker", () => {
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = routerAt("/");
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const idleKey = buildSidebarProjectSnapshots({
      projects: [project("idle")],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [idleKey] });

    const start = () =>
      register.mock.calls[0]![0]["chat.new"]!({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

    start();
    expect(openPicker).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: "local", projectId: "idle" });

    const remote = { ...project("remote"), environmentId: EnvironmentId.make("studio") };
    _projects.mockReturnValue([project("idle"), remote]);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("local")],
    });
    start();
    expect(handleNewThread).toHaveBeenLastCalledWith({
      environmentId: "studio",
      projectId: "remote",
    });
  });

  // A is one project on two computers, B is the only project the ordinary sidebar's filter allows.
  const A = "github.com/acme/a";
  const onStudio = { params: { environmentId: "studio", threadId: "a" } };
  const page = `/bots/${encodeURIComponent(A)}`;
  it.each([
    { on: "a thread of A", path: "/studio/a", search: { scope: A }, ...onStudio, opens: "studio" },
    { on: "A's page", path: page, search: { env: "studio", root: "/studio/a" }, opens: "studio" },
    { on: "a thread of B", path: "/local/b", search: { scope: A }, opens: "local" },
    {
      on: "a thread of B while A's first computer is away",
      path: "/local/b",
      search: { scope: A },
      away: "local",
      opens: "studio",
    },
    {
      on: "a thread of A whose computer is away",
      path: "/studio/a",
      search: { scope: A },
      ...onStudio,
      away: "studio",
      opens: null,
    },
    {
      on: "A's page on a computer that is away",
      path: page,
      search: { env: "studio", root: "/studio/a" },
      away: "studio",
      opens: null,
    },
    {
      on: "a thread this client has not loaded",
      path: "/studio/unknown",
      search: { scope: A },
      params: { environmentId: "studio", threadId: "unknown" },
      opens: null,
    },
    { on: "A's page with no computer chosen", path: page, search: {}, opens: null },
    { on: "a project that is gone", path: "/", search: { scope: "gone" }, opens: null },
  ])("keeps both commands in the open Bot project on $on", (scenario) => {
    const { path, search, params = { environmentId: "local", threadId: "b" }, opens } = scenario;
    const repositoryIdentity = {
      canonicalKey: A,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${A}.git` },
    } as const;
    const inA = (environmentId: string): Project => ({
      ...project("a"),
      environmentId: EnvironmentId.make(environmentId),
      workspaceRoot: `/${environmentId}/a`,
      repositoryIdentity,
    });
    // The spare computer holds no project. It keeps bots on when another computer is away.
    const connected = ["local", "studio", "spare"]
      .filter((id) => id !== scenario.away)
      .map((id) => EnvironmentId.make(id));
    const configs = new Map([[EnvironmentId.make("spare"), { settings: { botsEnabled: true } }]]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _atoms = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === environmentSummaries.connectedEnvironmentIdsAtom
          ? connected
          : atom === environmentPresentations.serverConfigsAtom
            ? configs
            : get(atom)) as typeof get);
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([inA("local"), inA("studio"), project("b")]);
    using _threads = vi
      .spyOn(entities, "readThreadShell")
      .mockImplementation(({ environmentId, threadId }) =>
        threadId === "unknown" ? null : ({ environmentId, projectId: threadId } as never),
      );
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    using stack = new DisposableStack();
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    useUiStateStore.setState({
      sidebarProjectScopeKeys: ["local:/projects/b"],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("studio")],
    });
    const classic = useUiStateStore.getState();
    stack.defer(installChatRouteCommands(routerAt(path, search, params)));

    for (const command of ["chat.new", "chat.newLocal"] as const) {
      handleNewThread.mockClear();
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      register.mock.calls[0]![0][command]!(event as unknown as KeyboardEvent);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(handleNewThread.mock.calls).toEqual(
        opens === null ? [] : [[{ environmentId: opens, projectId: "a" }, { scope: A }]],
      );
    }
    expect(openPicker).not.toHaveBeenCalled();
    expect(useUiStateStore.getState()).toBe(classic);
  });
});
