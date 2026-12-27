import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import { anyEnvironmentStartingAtom } from "../components/workflows/useWorkflowEnvironmentIds";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import * as newThread from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import { environmentProjects } from "../state/projects";
import * as sessionState from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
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

  // A is one project on two computers (only local has a ready provider); B is Classic's filter.
  const A = "github.com/acme/a";
  const pageOfA = `/bots/${encodeURIComponent(A)}`;
  const inBotThread = (environmentId: string, threadId: string) =>
    routerAt(`/${environmentId}/${threadId}`, { scope: A }, { environmentId, threadId });
  const classicFilters = {
    sidebarProjectScopeKeys: ["local:/projects/b"],
    sidebarExcludedEnvironmentIds: [EnvironmentId.make("studio")],
  };

  /** Where each command lands from `router`: the draft it opened, or null when it opened nothing. */
  function openWithBothCommands(
    router: AnyRouter,
    {
      away,
      botsOn = ["local", "studio", "spare"],
      duplicate,
    }: { away?: string; botsOn?: string[]; duplicate?: Partial<Project> } = {},
  ) {
    using stack = new DisposableStack();
    // Stubs the read itself, so atoms derived from these see the same computers.
    const answer = (atom: Atom.Atom<unknown>, value: unknown) => {
      const read = vi.spyOn(atom, "read").mockReturnValue(value);
      appAtomRegistry.refresh(atom);
      stack.defer(() => {
        read.mockRestore();
        appAtomRegistry.refresh(atom);
      });
    };
    const onComputer = (environmentId: string): Project => ({
      ...project("a"),
      environmentId: EnvironmentId.make(environmentId),
      workspaceRoot: `/${environmentId}/a`,
      repositoryIdentity: {
        canonicalKey: A,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${A}.git` },
      },
    });
    const computers = ["local", "studio", "spare"].map((id) => EnvironmentId.make(id));
    const configs = new Map<EnvironmentId, unknown>(
      computers.map((id) => [
        id,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botsEnabled: botsOn.includes(id),
            defaultThreadEnvMode: "local",
          },
          providers:
            id === "local"
              ? [
                  {
                    instanceId: "codex",
                    provider: "codex",
                    driver: "codex",
                    enabled: true,
                    installed: true,
                    version: "1.0.0",
                    status: "ready",
                    availability: "available",
                    auth: { status: "authenticated" },
                    models: [{ slug: "gpt-5", name: "GPT-5" }],
                  },
                ]
              : [],
        },
      ]),
    );
    answer(environmentProjects.projectsAtom, [
      onComputer("local"),
      onComputer("studio"),
      // A second record of studio's folder, whose threads name it instead of the first.
      ...(duplicate ? [{ ...onComputer("studio"), id: ProjectId.make("a2"), ...duplicate }] : []),
      project("b"),
    ]);
    answer(
      environmentSummaries.connectedEnvironmentIdsAtom,
      computers.filter((id) => id !== away),
    );
    answer(environmentPresentations.serverConfigsAtom, configs);
    answer(environmentServerConfigsAtom, configs);
    answer(anyEnvironmentStartingAtom, false);
    answer(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map(
        computers.map((id) => [id, { target: { environmentId: id }, enabled: true }]),
      ),
    });
    using _scope = vi.spyOn(sessionState, "readEnvironmentScope").mockReturnValue(true);
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _threads = vi
      .spyOn(entities, "readThreadShell")
      .mockImplementation(({ environmentId, threadId }) =>
        ["a", "a2", "b"].includes(threadId)
          ? ({ environmentId, projectId: threadId } as never)
          : null,
      );
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const uiState = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(uiState, true));
    useUiStateStore.setState(classicFilters);
    const drafts = useComposerDraftStore.getState();
    stack.defer(() => useComposerDraftStore.setState(drafts, true));
    const navigate = vi.fn(async (_to: unknown) => {});
    stack.defer(installChatRouteCommands(Object.assign(router, { navigate })));

    const run = (command: "chat.new" | "chat.newLocal") => {
      navigate.mockClear();
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      register.mock.calls[0]![0][command]!(event as unknown as KeyboardEvent);
      if (navigate.mock.calls.length === 0) return null;
      const { to, params, search } = navigate.mock.calls[0]![0] as {
        readonly to: string;
        readonly params: { readonly draftId: DraftId };
        readonly search: { readonly scope?: string };
      };
      const draft = useComposerDraftStore.getState().getDraftSession(params.draftId);
      return {
        to,
        search,
        environmentId: draft?.environmentId,
        projectId: draft?.projectId,
      };
    };
    const landed = { new: run("chat.new"), newLocal: run("chat.newLocal") };
    expect(openPicker).not.toHaveBeenCalled();
    expect(useUiStateStore.getState()).toMatchObject(classicFilters);
    return landed;
  }

  it.each([
    { thread: "a", computers: undefined },
    { thread: "a2", computers: { duplicate: { updatedAt: "2025-01-01T00:00:00.000Z" } } },
  ])("keeps a Bot thread's new thread on its own computer (project $thread)", (from) => {
    const onStudio = {
      to: "/draft/$draftId",
      search: { scope: A },
      environmentId: "studio",
      projectId: "a",
    };
    expect(openWithBothCommands(inBotThread("studio", from.thread), from.computers)).toEqual({
      new: onStudio,
      newLocal: onStudio,
    });
  });

  it.each([
    {
      from: "a thread whose computer, the last with bots on, is away",
      router: () => inBotThread("studio", "a"),
      computers: { away: "studio", botsOn: ["studio"] },
    },
    {
      from: "a thread of an archived record of the same folder",
      router: () => inBotThread("studio", "a2"),
      computers: {
        duplicate: {
          archivedAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
      },
    },
    { from: "another project's thread", router: () => inBotThread("local", "b") },
    { from: "a thread not loaded yet", router: () => inBotThread("studio", "unknown") },
    { from: "the project page with no computer chosen", router: () => routerAt(pageOfA) },
  ])("opens nothing in a Bot project from $from", ({ router, computers }) => {
    expect(openWithBothCommands(router(), computers)).toEqual({ new: null, newLocal: null });
  });

  it("falls through to Classic on a Bot project's page while bots are off", () => {
    const router = routerAt(pageOfA, { env: "studio", root: "/studio/a" });
    const classic = { to: "/draft/$draftId", search: {}, environmentId: "local" };
    expect(openWithBothCommands(router, { botsOn: [] })).toEqual({
      new: { ...classic, projectId: "b" },
      newLocal: { ...classic, projectId: "a" },
    });
  });
});
