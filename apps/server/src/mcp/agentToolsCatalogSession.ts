import type {
  AgentToolsList,
  AgentToolsListInput,
  ObservedT3ToolList,
  ThreadToolOverrides,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  buildAgentToolsCatalog,
  LOCAL_SCAN_MAX_PROJECTS,
  type LocalProjectSkill,
  resolveSkillSources,
  scanProjectSkillHeaders,
} from "./agentToolsCatalog.ts";
import { listAgentTools } from "./resolveAgentTools.ts";

/** The registered-project fields the catalog reads; script commands are never copied out. */
export interface CatalogProjectShell {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null | undefined;
  readonly scripts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** What `listAgentTools` reads for the thread's own project and folder. */
export interface AgentToolsListing {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly cwd: string | undefined;
}

export interface AgentToolsCatalogSessionDeps<E> {
  /** A failed read leaves the catalog empty and partial. */
  readonly listShells: Effect.Effect<ReadonlyArray<CatalogProjectShell>, E>;
  /** The MCP session registry, when the server runs one; it says which T3 tools a thread saw. */
  readonly pickerRegistry?:
    | {
        readonly observedTools: (
          thread: ThreadId,
          provider: ProviderInstanceId,
        ) => Effect.Effect<ReadonlyArray<ObservedT3ToolList> | undefined>;
      }
    | undefined;
}

export interface AgentToolsCatalogSession {
  /**
   * The thread's tool listing, plus the cross-project catalog when `acrossProjects` is set and
   * the composer provider's observed T3 tools when it is the thread's own provider.
   */
  readonly list: (
    input: Pick<AgentToolsListInput, "pickerProvider" | "threadId" | "acrossProjects" | "refresh">,
    threadProvider: ProviderInstanceId | undefined,
    listing: AgentToolsListing,
  ) => Effect.Effect<AgentToolsList, never, FileSystem.FileSystem | Path.Path>;
}

/**
 * One WebSocket session's Workspace prompts catalog. It holds the SKILL.md headers and skill
 * sources the last explicit refresh read, so later reads reuse them without touching disk.
 */
export function makeAgentToolsCatalogSession<E>(
  deps: AgentToolsCatalogSessionDeps<E>,
): AgentToolsCatalogSession {
  // SKILL.md headers read on an explicit catalog refresh, by project and root, for this session.
  const catalogLocalScans = new Map<
    ProjectId,
    {
      readonly root: string;
      readonly skills: ReadonlyArray<LocalProjectSkill>;
      readonly partial: boolean;
    }
  >();
  // Each skill file's source as the last explicit refresh read it; empty until one runs.
  let catalogSkillSources: { sources: ReadonlyMap<string, string>; partial: boolean } = {
    sources: new Map(),
    partial: false,
  };
  /**
   * Every registered project's capabilities from cached provider reports. Starts no provider
   * session and leaves the providers' workspace snapshots alone; `refresh` only reads
   * SKILL.md headers in registered roots to find files added after a provider reported.
   */
  const agentToolsCatalog = Effect.fnUntraced(function* (request: {
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly projectId: ProjectId | null;
    readonly overrides: ThreadToolOverrides | undefined;
    readonly cwd: string | undefined;
    readonly pickerProvider: ProviderInstanceId | undefined;
    readonly refresh: boolean;
  }) {
    const shells = yield* deps.listShells.pipe(Effect.option);
    if (Option.isNone(shells)) return { entries: [], partial: true };
    const projects = shells.value
      .filter((shell) => shell.archivedAt == null || shell.id === request.projectId)
      .map((shell) => ({
        id: shell.id,
        name: shell.title,
        workspaceRoot: shell.workspaceRoot,
        scripts: shell.scripts.map(({ id, name }) => ({ id, name })),
      }));
    const build = () => {
      const localScans = new Map<ProjectId, ReadonlyArray<LocalProjectSkill>>();
      let partial = projects.length > LOCAL_SCAN_MAX_PROJECTS;
      for (const project of projects) {
        const scan = catalogLocalScans.get(project.id);
        if (scan !== undefined && scan.root === project.workspaceRoot) {
          localScans.set(project.id, scan.skills);
          partial ||= scan.partial;
        }
      }
      const catalog = buildAgentToolsCatalog({
        settings: request.settings,
        activeProjectId: request.projectId,
        threadOverrides: request.overrides,
        activeCwd: request.cwd,
        providers: request.providers,
        pickerProvider: request.pickerProvider,
        projects,
        localScans,
        skillSources: catalogSkillSources.sources,
      });
      return partial || catalogSkillSources.partial ? { ...catalog, partial: true } : catalog;
    };
    if (!request.refresh) return build();
    for (const projectId of catalogLocalScans.keys())
      if (!projects.some((project) => project.id === projectId))
        catalogLocalScans.delete(projectId);
    const toScan = projects.slice(0, LOCAL_SCAN_MAX_PROJECTS);
    yield* Effect.forEach(
      toScan,
      (project) =>
        scanProjectSkillHeaders(project.workspaceRoot).pipe(
          Effect.map((scan) =>
            catalogLocalScans.set(project.id, { root: project.workspaceRoot, ...scan }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    // Which reported skill files are exact pointers; plugin skills are never aliases.
    const skillPaths = [
      ...request.providers
        .flatMap((provider) =>
          provider.enabled
            ? [
                ...provider.skills,
                ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
              ]
            : [],
        )
        .filter((skill) => skill.plugin === undefined)
        .map((skill) => skill.path),
      ...[...catalogLocalScans.values()].flatMap((scan) => scan.skills.map((s) => s.path)),
    ];
    catalogSkillSources = yield* resolveSkillSources(skillPaths);
    return build();
  });

  const list: AgentToolsCatalogSession["list"] = Effect.fnUntraced(
    function* (input, threadProvider, listing) {
      const listed = listAgentTools({ ...listing, pickerProvider: input.pickerProvider });
      const inventory: AgentToolsList =
        input.acrossProjects === true
          ? {
              ...listed,
              catalog: yield* agentToolsCatalog({
                ...listing,
                pickerProvider: input.pickerProvider,
                refresh: input.refresh === true,
              }),
            }
          : listed;
      if (!input.pickerProvider || !input.threadId || threadProvider !== input.pickerProvider)
        return inventory;
      const observed = deps.pickerRegistry
        ? yield* deps.pickerRegistry.observedTools(input.threadId, input.pickerProvider)
        : undefined;
      return observed ? { ...inventory, observedT3Tools: observed } : inventory;
    },
  );

  return { list };
}
