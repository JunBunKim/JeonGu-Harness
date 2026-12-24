import type {
  AgentToolsCatalog,
  AgentToolsCatalogEntry,
  AgentToolsCatalogGap,
  ThreadToolOverrides,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

/**
 * The environment-wide catalog the workspace prompt picker browses: every registered project's
 * skills, plugins, T3 connections and script labels, read from what providers already reported.
 * It never starts a session, never reads another thread's observed tools, and never returns a
 * command line, URL, header or credential.
 */

/** A registered T3 project, as much of it as the catalog shows. */
export interface CatalogProject {
  readonly id: ProjectId;
  readonly name: string;
  readonly workspaceRoot: string;
  /** Labels only: a script's command never leaves the server. */
  readonly scripts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** Plugin records as providers report them; read structurally so older snapshots still decode. */
interface ReportedPlugin {
  readonly id: string;
  readonly name?: string | undefined;
  readonly enabled: boolean;
  /** The provider's install scope, when it reports one. */
  readonly scope?: string | undefined;
}
type WithPlugins = { readonly plugins?: ReadonlyArray<ReportedPlugin> | undefined };

/** A SKILL.md header read from a registered project root on an explicit refresh. */
export interface LocalProjectSkill {
  readonly name: string;
  readonly description?: string | undefined;
  readonly path: string;
}

export interface BuildCatalogInput {
  readonly settings: ServerSettings;
  readonly activeProjectId: ProjectId | null;
  readonly threadOverrides: ThreadToolOverrides | undefined;
  /** The folder the active thread works in: its worktree, else the project root. */
  readonly activeCwd?: string | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The composer's provider; without one, any enabled provider counts as here. */
  readonly pickerProvider?: ProviderInstanceId | undefined;
  readonly projects: ReadonlyArray<CatalogProject>;
  /** Local SKILL.md reads by project, for projects no provider has reported. */
  readonly localScans?: ReadonlyMap<ProjectId, ReadonlyArray<LocalProjectSkill>> | undefined;
  /** From the last explicit refresh: each read skill file's source, keyed as `normalize` keys. */
  readonly skillSources?: ReadonlyMap<string, string> | undefined;
}

/** Enough rows for any real machine; past it the catalog says it is partial. */
const CATALOG_MAX_ENTRIES = 2_000;

const KIND_ORDER = { skill: 0, plugin: 1, connection: 2, script: 3 } as const;

const normalize = (value: string) =>
  normalizeProjectPathForComparison(value).replaceAll("\\", "/").replace(/\/+$/, "");

/**
 * Scopes a provider gives to skills that belong to the user or the machine, never to a project:
 * Claude `user` (also its managed and synced roots), Codex `user`, `system` and `admin`, Cursor
 * `system`. A report from a project folder still lists them, so the folder never owns them.
 */
const USER_LEVEL_SCOPES = new Set(["user", "system", "admin", "managed"]);
const isUserLevel = (skill: ServerProviderSkill) =>
  skill.scope !== undefined && USER_LEVEL_SCOPES.has(skill.scope.toLowerCase());

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

interface SkillRow {
  base: ServerProviderSkill;
  machine: boolean;
  /** Projects whose workspace report lists this file, in report order. */
  readonly reportedIn: ProjectId[];
  /** The record in the active workspace report, when there is one. */
  active?: ServerProviderSkill;
}

interface PluginRow {
  readonly id: string;
  name?: string | undefined;
  /** Set when the provider's machine report (its list, else its skills) names the plugin. */
  machineEnabled?: boolean | undefined;
  /** Set when the active workspace's report names it. */
  activeEnabled?: boolean | undefined;
  /** Set when any project's workspace report names it. */
  projectEnabled?: boolean | undefined;
  readonly reportedIn: ProjectId[];
  /** Every install scope any report gave the plugin. */
  readonly scopes: Set<string>;
}

export function buildAgentToolsCatalog(input: BuildCatalogInput): AgentToolsCatalog {
  const projectsById = new Map(input.projects.map((project) => [project.id, project]));
  const roots = input.projects.map((project) => ({
    project,
    root: normalize(project.workspaceRoot),
  }));
  const activeProject =
    input.activeProjectId === null ? undefined : projectsById.get(input.activeProjectId);
  const activeCwd = input.activeCwd === undefined ? undefined : normalize(input.activeCwd);

  const activeEffective = applyThreadToolOverrides(
    resolveProjectSettings(input.settings, input.activeProjectId).settings,
    input.threadOverrides,
  );
  const projectSettingsCache = new Map<ProjectId, ServerSettings>();
  const settingsFor = (projectId: ProjectId): ServerSettings => {
    if (projectId === input.activeProjectId) return activeEffective;
    let resolved = projectSettingsCache.get(projectId);
    if (resolved === undefined) {
      resolved = resolveProjectSettings(input.settings, projectId).settings;
      projectSettingsCache.set(projectId, resolved);
    }
    return resolved;
  };
  /** Rows of one project follow that project's switches; user-level rows follow the active ones. */
  const skillSwitchedOff = (projectId: ProjectId | undefined, name: string) =>
    isSkillDisabled(
      (projectId === undefined ? activeEffective : settingsFor(projectId)).disabledSkills,
      name,
    );
  const owningProject = (path: string): CatalogProject | undefined =>
    roots.find(({ root }) => isUnder(path, root))?.project;

  const entries: AgentToolsCatalogEntry[] = [];
  const gaps: AgentToolsCatalogGap[] = [];
  let pluginsUnreported = false;
  const reportedPaths = new Set<string>();
  const sourceOf = (key: string) => {
    const sourcePath = input.skillSources?.get(key);
    return sourcePath === undefined ? {} : { sourcePath };
  };

  const providers = input.providers.filter((provider) => provider.enabled);
  for (const provider of providers) {
    const here = input.pickerProvider === undefined || provider.instanceId === input.pickerProvider;
    const providerName = provider.displayName ?? provider.instanceId;
    // One report per project: the active thread's own folder first, then the project root.
    const reports = new Map<ProjectId, NonNullable<ServerProvider["workspaceSnapshots"]>[number]>();
    let activeReport: NonNullable<ServerProvider["workspaceSnapshots"]>[number] | undefined;
    for (const snapshot of provider.workspaceSnapshots ?? []) {
      const cwd = normalize(snapshot.cwd);
      if (activeProject !== undefined && cwd === activeCwd) {
        activeReport = snapshot;
        reports.set(activeProject.id, snapshot);
        continue;
      }
      const project = roots.find(({ root }) => root === cwd)?.project;
      if (project === undefined || reports.has(project.id)) continue;
      // A thread's worktree with no report yet: the project root's report stands in.
      if (project.id === activeProject?.id) activeReport ??= snapshot;
      reports.set(project.id, snapshot);
    }
    for (const project of input.projects) {
      if (!reports.has(project.id))
        gaps.push({
          projectId: project.id,
          projectName: project.name,
          providerId: provider.instanceId,
          ...(provider.displayName === undefined ? {} : { providerName: provider.displayName }),
        });
    }

    // ── Skills, one row per file this provider reported ──
    const skills = new Map<string, SkillRow>();
    for (const skill of provider.skills) {
      const key = normalize(skill.path);
      skills.set(key, { base: skill, machine: true, reportedIn: [] });
    }
    for (const [projectId, snapshot] of reports) {
      for (const skill of snapshot.skills) {
        const key = normalize(skill.path);
        const row = skills.get(key) ?? {
          base: skill,
          machine: false,
          reportedIn: [],
        };
        if (!row.reportedIn.includes(projectId)) row.reportedIn.push(projectId);
        if (snapshot === activeReport) row.active = skill;
        skills.set(key, row);
      }
    }
    for (const [key, row] of skills) {
      reportedPaths.add(key);
      const record = row.active ?? row.base;
      const reportedOnlyByProjects = !row.machine;
      const owner = isUserLevel(record)
        ? undefined
        : (owningProject(key) ??
          (reportedOnlyByProjects
            ? projectsById.get(
                activeProject !== undefined && row.reportedIn.includes(activeProject.id)
                  ? activeProject.id
                  : row.reportedIn[0]!,
              )
            : undefined));
      const switchedOff = skillSwitchedOff(owner?.id, record.name);
      // The active report replaces the machine list for this folder, as in the composer.
      const loadedHere =
        activeReport !== undefined
          ? row.active !== undefined && row.active.enabled
          : row.machine && row.base.enabled && (owner === undefined || owner === activeProject);
      entries.push({
        kind: "skill",
        id: `skill:${provider.instanceId}:${key}`,
        name: record.name,
        ...(record.description === undefined ? {} : { description: record.description }),
        path: record.path,
        ...sourceOf(key),
        ...(owner === undefined ? {} : { projectId: owner.id, projectName: owner.name }),
        providerId: provider.instanceId,
        providerName,
        // A T3 switch only ever turns a provider's skill off, never on.
        enabled: record.enabled && !switchedOff,
        availableHere:
          here &&
          loadedHere &&
          (owner === undefined || owner === activeProject) &&
          !skillSwitchedOff(undefined, record.name),
        ...(record.userInvocationOnly === undefined
          ? {}
          : { userInvocationOnly: record.userInvocationOnly }),
        ...(record.userInvocable === undefined ? {} : { userInvocable: record.userInvocable }),
        source: "provider",
      });
    }

    // ── Plugins: the provider's own lists, plus plugins only known from their skills ──
    const plugins = new Map<string, PluginRow>();
    const pluginRow = (plugin: {
      readonly id: string;
      readonly name?: string | undefined;
      readonly scope?: string | undefined;
    }) => {
      const row = plugins.get(plugin.id) ?? { id: plugin.id, reportedIn: [], scopes: new Set() };
      row.name ??= plugin.name;
      if (plugin.scope !== undefined) row.scopes.add(plugin.scope);
      plugins.set(plugin.id, row);
      return row;
    };
    const machinePlugins = (provider as WithPlugins).plugins;
    if (machinePlugins === undefined) pluginsUnreported = true;
    for (const plugin of machinePlugins ?? []) pluginRow(plugin).machineEnabled = plugin.enabled;
    for (const skill of provider.skills) {
      if (skill.plugin === undefined) continue;
      const row = pluginRow(skill.plugin);
      if (machinePlugins === undefined)
        row.machineEnabled = (row.machineEnabled ?? false) || skill.enabled;
    }
    // A plugin whose skills the provider files as user-level is installed for the user.
    const userLevelPlugins = new Set(
      [...provider.skills, ...[...reports.values()].flatMap((snapshot) => snapshot.skills)]
        .filter((skill) => skill.plugin !== undefined && isUserLevel(skill))
        .map((skill) => skill.plugin!.id),
    );
    let activeListsPlugins = false;
    for (const [projectId, snapshot] of reports) {
      const active = snapshot === activeReport;
      const listed = (snapshot as WithPlugins).plugins;
      if (active) activeListsPlugins = listed !== undefined;
      // Without its own list, a workspace report still names the plugins its skills came from.
      const seen: ReadonlyArray<{ plugin: ReportedPlugin; enabled: boolean }> =
        listed !== undefined
          ? listed.map((plugin) => ({ plugin, enabled: plugin.enabled }))
          : snapshot.skills.flatMap((skill) =>
              skill.plugin === undefined
                ? []
                : [{ plugin: { ...skill.plugin, enabled: skill.enabled }, enabled: skill.enabled }],
            );
      for (const { plugin, enabled } of seen) {
        const row = pluginRow(plugin);
        if (!row.reportedIn.includes(projectId)) row.reportedIn.push(projectId);
        row.projectEnabled = (row.projectEnabled ?? false) || enabled;
        if (active) row.activeEnabled = (row.activeEnabled ?? false) || enabled;
      }
    }
    for (const row of plugins.values()) {
      // A scope every report agrees on settles ownership; mixed or unknown falls back to evidence.
      const scope = row.scopes.size === 1 ? [...row.scopes][0] : undefined;
      const userLevel =
        scope === "user" ||
        (scope !== "project" && (row.machineEnabled !== undefined || userLevelPlugins.has(row.id)));
      const owner =
        userLevel || row.reportedIn.length === 0
          ? undefined
          : projectsById.get(
              activeProject !== undefined && row.reportedIn.includes(activeProject.id)
                ? activeProject.id
                : row.reportedIn[0]!,
            );
      // A workspace list that leaves a plugin out means the folder does not load it.
      const enabledHere =
        activeReport !== undefined && activeListsPlugins
          ? row.activeEnabled === true
          : (row.activeEnabled ?? (owner === undefined ? (row.machineEnabled ?? false) : false));
      entries.push({
        kind: "plugin",
        id: `plugin:${provider.instanceId}:${row.id}`,
        name: row.name ?? row.id,
        ...(owner === undefined ? {} : { projectId: owner.id, projectName: owner.name }),
        providerId: provider.instanceId,
        providerName,
        enabled: row.activeEnabled ?? row.machineEnabled ?? row.projectEnabled ?? false,
        availableHere: here && enabledHere,
        source: "provider",
      });
    }
  }

  // ── T3 connections: names and switches only ──
  const activeOwn =
    input.activeProjectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.activeProjectId]?.mcpServers;
  for (const [name, server] of Object.entries(input.settings.mcpServers)) {
    const replacedHere = activeOwn?.[name]?.transport !== undefined;
    const enabled = replacedHere
      ? server.enabled
      : (activeEffective.mcpServers[name]?.enabled ?? server.enabled);
    entries.push({
      kind: "connection",
      id: `connection:settings:${name}`,
      name,
      enabled,
      availableHere: !replacedHere && enabled,
    });
  }
  for (const project of input.projects) {
    const own = input.settings.projectSettingsOverrides[project.id]?.mcpServers ?? {};
    for (const [name, override] of Object.entries(own)) {
      if (override?.transport === undefined) continue;
      const enabled = settingsFor(project.id).mcpServers[name]?.enabled ?? override.enabled;
      entries.push({
        kind: "connection",
        id: `connection:project:${project.id}:${name}`,
        name,
        projectId: project.id,
        projectName: project.name,
        enabled,
        availableHere: project === activeProject && enabled,
      });
    }
  }

  // ── Project script labels ──
  for (const project of input.projects) {
    for (const script of project.scripts) {
      entries.push({
        kind: "script",
        id: `script:${project.id}:${script.id}`,
        name: script.name,
        projectId: project.id,
        projectName: project.name,
        enabled: true,
        availableHere: project === activeProject,
      });
    }
  }

  // Include newly added files that a provider's cached report hasn't seen yet.
  for (const [projectId, skills] of input.localScans ?? []) {
    const project = projectsById.get(projectId);
    if (project === undefined) continue;
    for (const skill of skills) {
      const key = normalize(skill.path);
      if (reportedPaths.has(key)) continue;
      reportedPaths.add(key);
      entries.push({
        kind: "skill",
        id: `skill:local:${key}`,
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        path: skill.path,
        ...sourceOf(key),
        projectId: project.id,
        projectName: project.name,
        enabled: !skillSwitchedOff(project.id, skill.name),
        // No provider has confirmed it loads this file.
        availableHere: false,
        source: "local-scan",
      });
    }
  }

  entries.sort(
    (left, right) =>
      KIND_ORDER[left.kind] - KIND_ORDER[right.kind] ||
      left.name.localeCompare(right.name) ||
      (left.projectName ?? "").localeCompare(right.projectName ?? "") ||
      (left.providerId ?? "").localeCompare(right.providerId ?? "") ||
      left.id.localeCompare(right.id),
  );
  const truncated = entries.length > CATALOG_MAX_ENTRIES;
  return {
    entries: truncated ? entries.slice(0, CATALOG_MAX_ENTRIES) : entries,
    partial: truncated || pluginsUnreported || gaps.length > 0,
    ...(gaps.length === 0 ? {} : { unreported: gaps }),
  };
}

// ── Bounded local discovery ──────────────────────────────────────────

/** Project skill folders the supported agents read, relative to a project root. */
const PROJECT_SKILL_DIRECTORIES = [
  ".claude/skills",
  ".agents/skills",
  ".codex/skills",
  ".cursor/skills",
  ".gemini/skills",
  ".agent/skills",
] as const;
export const LOCAL_SCAN_MAX_PROJECTS = 32;
const LOCAL_SCAN_MAX_SKILLS_PER_DIRECTORY = 64;
const LOCAL_SCAN_MAX_SKILL_BYTES = 64 * 1024;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** `name` and `description` from a SKILL.md header; nothing else is read. */
export function parseSkillHeader(contents: string): { name?: string; description?: string } {
  const block = FRONTMATTER.exec(contents)?.[1];
  if (block === undefined) return {};
  const header: { name?: string; description?: string } = {};
  for (const line of block.split(/\r?\n/)) {
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = match[2]!
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2")
      .trim();
    if (value && !value.startsWith("|") && !value.startsWith(">"))
      header[match[1] as "name"] = value;
  }
  return header;
}

/**
 * SKILL.md headers in a registered project's own skill folders. Reads files only: no agent,
 * model turn, MCP server or project hook runs, and nothing outside those folders is listed.
 */
export const scanProjectSkillHeaders = Effect.fn("scanProjectSkillHeaders")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  { skills: ReadonlyArray<LocalProjectSkill>; partial: boolean },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skills: LocalProjectSkill[] = [];
  let partial = false;
  const read = <A>(operation: Effect.Effect<A, PlatformError.PlatformError>) =>
    operation.pipe(
      Effect.catch((error) => {
        if (error.reason._tag !== "NotFound") partial = true;
        return Effect.undefined;
      }),
    );
  const canonicalRoot = yield* fileSystem.realPath(workspaceRoot).pipe(Effect.option);
  if (canonicalRoot._tag === "None") return { skills, partial: true };
  const root = normalize(canonicalRoot.value);
  for (const relative of PROJECT_SKILL_DIRECTORIES) {
    const directory = path.join(workspaceRoot, ...relative.split("/"));
    const canonicalDirectory = yield* read(fileSystem.realPath(directory));
    if (!canonicalDirectory) continue;
    if (!isUnder(normalize(canonicalDirectory), root)) {
      partial = true;
      continue;
    }
    const names = yield* read(fileSystem.readDirectory(canonicalDirectory));
    if (!names) continue;
    if (names.length > LOCAL_SCAN_MAX_SKILLS_PER_DIRECTORY) partial = true;
    for (const entry of [...names].sort().slice(0, LOCAL_SCAN_MAX_SKILLS_PER_DIRECTORY)) {
      const skillPath = path.join(directory, entry, "SKILL.md");
      const canonicalFile = yield* read(fileSystem.realPath(skillPath));
      if (!canonicalFile) continue;
      if (!isUnder(normalize(canonicalFile), root)) {
        partial = true;
        continue;
      }
      const info = yield* read(fileSystem.stat(canonicalFile));
      if (!info || info.type !== "File") continue;
      if (Number(info.size) > LOCAL_SCAN_MAX_SKILL_BYTES) {
        partial = true;
        continue;
      }
      const contents = yield* read(fileSystem.readFileString(canonicalFile));
      if (contents === undefined) continue;
      const header = parseSkillHeader(contents);
      skills.push({
        name: header.name ?? entry,
        ...(header.description === undefined ? {} : { description: header.description }),
        path: skillPath,
      });
    }
  }
  return { skills, partial };
});

// ── Skill sources: which reported files are exact pointers ───────────

const SKILL_SOURCE_MAX_FILES = 1_024;

/** The pointer `~/.shared-skills/check.py --write-pointers` writes under the shared frontmatter. */
const SHARED_POINTER =
  /^\r?\nThe text of this skill is kept in the shared skills folder on this PC:\r?\n\r?\n`([^`\r\n]+)`\r?\n\r?\nRead that file now and follow it\.[^\r\n]*(?:\r?\n)?$/u;
/** A project wrapper: one link, relative to the wrapper's folder, and nothing else. */
const PROJECT_POINTER =
  /^\r?\nRead \[[^\]\r\n]+\]\(<?([^()<>\r\n]+)>?\) at the project root and follow it\.(?:\r?\n)?$/u;

/** The file a whole-body pointer names, absolute or relative as written; else undefined. */
function pointerTarget(body: string): { target: string; relative: boolean } | undefined {
  const shared = SHARED_POINTER.exec(body)?.[1];
  if (shared !== undefined) return { target: shared, relative: false };
  const local = PROJECT_POINTER.exec(body)?.[1];
  return local === undefined ? undefined : { target: local, relative: true };
}

/**
 * Each skill file's source (`normalize` keys): its own real path, or the SKILL.md a whole-body
 * pointer names when that exists, is no pointer, and has byte-identical frontmatter. Explicit
 * refresh only; reads at most 64 KiB per file and returns paths, never file text.
 */
export const resolveSkillSources = Effect.fn("resolveSkillSources")(function* (
  paths: ReadonlyArray<string>,
): Effect.fn.Return<
  { sources: ReadonlyMap<string, string>; partial: boolean },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sources = new Map<string, string>();
  const unique = [...new Map(paths.map((file) => [normalize(file), file])).entries()];
  const partial = unique.length > SKILL_SOURCE_MAX_FILES;
  const readSkill = Effect.fnUntraced(function* (file: string) {
    const real = yield* fileSystem.realPath(file);
    const info = yield* fileSystem.stat(real);
    if (info.type !== "File" || Number(info.size) > LOCAL_SCAN_MAX_SKILL_BYTES) return undefined;
    const contents = yield* fileSystem.readFileString(real);
    const head = FRONTMATTER.exec(contents)?.[0];
    return { real, head, body: head === undefined ? "" : contents.slice(head.length) };
  });
  const sourceOf = Effect.fnUntraced(function* (file: string) {
    const own = yield* readSkill(file);
    if (own === undefined) return undefined;
    const pointer = own.head === undefined ? undefined : pointerTarget(own.body);
    if (pointer === undefined || path.basename(pointer.target) !== "SKILL.md") return own.real;
    if (pointer.relative === path.isAbsolute(pointer.target)) return own.real;
    const target = yield* readSkill(
      pointer.relative ? path.resolve(path.dirname(file), pointer.target) : pointer.target,
    ).pipe(Effect.orElseSucceed(() => undefined));
    return target !== undefined &&
      target.head === own.head &&
      pointerTarget(target.body) === undefined
      ? target.real
      : own.real;
  });
  yield* Effect.forEach(
    unique.slice(0, SKILL_SOURCE_MAX_FILES),
    ([key, file]) =>
      sourceOf(file).pipe(
        Effect.map((source) => {
          if (source !== undefined) sources.set(key, normalize(source));
        }),
        Effect.ignore,
      ),
    { concurrency: 8, discard: true },
  );
  return { sources, partial };
});
