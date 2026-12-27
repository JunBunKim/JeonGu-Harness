import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import { anyEnvironmentStartingAtom } from "../components/workflows/useWorkflowEnvironmentIds";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import * as newThread from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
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

  // A is one project on two computers (only local has a ready provider); B is the Classic filter target.
  const A = "github.com/acme/a";
  const S = "github.com/acme/single";
  const page = `/bots/${encodeURIComponent(A)}`;
  const singlePage = `/bots/${encodeURIComponent(S)}`;
  const botScenarios: ReadonlyArray<{
    readonly on: string;
    readonly path: string;
    readonly search: Record<string, string>;
    readonly params?: Record<string, string>;
    readonly scope?: string;
    readonly projectId?: string;
    readonly localProjectId?: string;
    readonly draft?: { readonly environmentId: string; readonly projectId: string };
    readonly away?: string;
    /** Bots are enabled only on studio, so no connected computer has bots while studio is away. */
    readonly botsOnlyOnStudio?: boolean;
    readonly botsOff?: boolean;
    readonly opens: string | null;
    readonly expectedScope?: string | undefined;
  }> = [
    {
      on: "a thread of A on studio (keeping studio despite no ready provider there)",
      path: "/studio/a",
      search: { scope: A },
      params: { environmentId: "studio", threadId: "a" },
      opens: "studio",
    },
    {
      on: "a draft of A on studio",
      path: "/draft/draft-a",
      search: { scope: A },
      params: { draftId: "draft-a" },
      draft: { environmentId: "studio", projectId: "a" },
      opens: "studio",
    },
    {
      on: "A's page with an explicit checkout",
      path: page,
      search: { env: "studio", root: "/studio/a" },
      opens: "studio",
    },
    {
      on: "a single-computer Bot project's page",
      path: singlePage,
      search: {},
      scope: S,
      projectId: "single",
      opens: "studio",
    },
    { on: "A's page with no computer chosen", path: page, search: {}, opens: null },
    {
      on: "A's page on a computer that is away",
      path: page,
      search: { env: "studio", root: "/studio/a" },
      away: "studio",
      opens: null,
    },
    {
      on: "a thread of A whose computer, the last with bots on, is away",
      path: "/studio/a",
      search: { scope: A },
      params: { environmentId: "studio", threadId: "a" },
      away: "studio",
      botsOnlyOnStudio: true,
      opens: null,
    },
    {
      on: "a thread this client has not loaded",
      path: "/studio/unknown",
      search: { scope: A },
      params: { environmentId: "studio", threadId: "unknown" },
      opens: null,
    },
    {
      on: "a thread belonging to another project",
      path: "/local/b",
      search: { scope: A },
      params: { environmentId: "local", threadId: "b" },
      opens: null,
    },
    { on: "a project that is gone", path: "/", search: { scope: "gone" }, opens: null },
    {
      on: "A's project page when Bots are off (falling through to Classic)",
      path: page,
      search: { env: "studio", root: "/studio/a" },
      botsOff: true,
      projectId: "b",
      localProjectId: "a",
      opens: "local",
      expectedScope: undefined,
    },
  ];
  it.each(botScenarios)("keeps both commands in the open Bot project on $on", (scenario) => {
    const {
      path,
      search,
      params = {},
      scope = A,
      projectId = "a",
      localProjectId = projectId,
      opens,
    } = scenario;
    const expectedScope = "expectedScope" in scenario ? scenario.expectedScope : scope;
    const repo = (canonicalKey: string) =>
      ({
        canonicalKey,
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://${canonicalKey}.git`,
        },
      }) as const;
    const inA = (environmentId: string): Project => ({
      ...project("a"),
      environmentId: EnvironmentId.make(environmentId),
      workspaceRoot: `/${environmentId}/a`,
      repositoryIdentity: repo(A),
    });
    const inSingle: Project = {
      ...project("single"),
      environmentId: EnvironmentId.make("studio"),
      workspaceRoot: "/studio/single",
      repositoryIdentity: repo(S),
    };
    const allProjects = [inA("local"), inA("studio"), inSingle, project("b")];
    // The spare computer holds no project and keeps bots on when studio is away in non-last-bot cases.
    const computers = ["local", "studio", "spare"].map((id) => EnvironmentId.make(id));
    const connected = computers.filter((id) => id !== scenario.away);
    const readyProvider = {
      provider: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      availability: "available",
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-5", name: "GPT-5" }],
    };
    const configs = new Map<EnvironmentId, unknown>(
      computers.map((id) => [
        id,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botsEnabled: !scenario.botsOff && (!scenario.botsOnlyOnStudio || id === "studio"),
          },
          providers: id === "local" ? [readyProvider] : [],
        },
      ]),
    );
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
    answer(environmentSummaries.connectedEnvironmentIdsAtom, connected);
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
    using _projects = vi.spyOn(entities, "readProjects").mockReturnValue(allProjects);
    using _project = vi
      .spyOn(entities, "readProject")
      .mockImplementation(
        (ref) =>
          allProjects.find(
            (candidate) =>
              candidate.environmentId === ref.environmentId && candidate.id === ref.projectId,
          ) ?? null,
      );
    using _threads = vi
      .spyOn(entities, "readThreadShell")
      .mockImplementation(({ environmentId, threadId }) =>
        threadId === "unknown" ? null : ({ environmentId, projectId: threadId } as never),
      );
    const draftState = useComposerDraftStore.getState();
    using _draftSession = vi.spyOn(draftState, "getDraftSession").mockImplementation((draftId) =>
      scenario.draft && draftId === params.draftId
        ? ({
            environmentId: EnvironmentId.make(scenario.draft.environmentId),
            projectId: ProjectId.make(scenario.draft.projectId),
          } as never)
        : null,
    );
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    const classicScopeKeys = ["local:/projects/b"];
    const classicExcluded = [EnvironmentId.make("studio")];
    useUiStateStore.setState({
      sidebarProjectScopeKeys: classicScopeKeys,
      sidebarExcludedEnvironmentIds: classicExcluded,
    });
    stack.defer(installChatRouteCommands(routerAt(path, search, params)));

    for (const command of ["chat.new", "chat.newLocal"] as const) {
      handleNewThread.mockClear();
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      register.mock.calls[0]![0][command]!(event as unknown as KeyboardEvent);
      if (opens === null) {
        expect(handleNewThread).not.toHaveBeenCalled();
      } else if (expectedScope === undefined) {
        expect(handleNewThread).toHaveBeenCalledOnce();
        expect(handleNewThread).toHaveBeenCalledWith({
          environmentId: opens,
          projectId: command === "chat.newLocal" ? localProjectId : projectId,
        });
      } else {
        expect(handleNewThread).toHaveBeenCalledOnce();
        expect(handleNewThread).toHaveBeenCalledWith(
          { environmentId: opens, projectId },
          { scope: expectedScope },
        );
      }
    }
    expect(openPicker).not.toHaveBeenCalled();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(classicScopeKeys);
    expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual(classicExcluded);
  });
});
