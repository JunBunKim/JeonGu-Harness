import {
  type AgentToolsCatalog,
  type AgentToolsCatalogEntry,
  type AgentToolsCatalogGap,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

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
}

/** Enough rows for any real machine; past it the catalog says it is partial. */
const CATALOG_MAX_ENTRIES = 2_000;

const KIND_ORDER = { skill: 0, plugin: 1, connection: 2, script: 3 } as const;

const normalize = (value: string) =>
  normalizeProjectPathForComparison(value).replaceAll("\\", "/").replace(/\/+$/, "");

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
      const reportedOnlyByProjects = !row.machine;
      const owner =
        owningProject(key) ??
        (reportedOnlyByProjects
          ? projectsById.get(
              activeProject !== undefined && row.reportedIn.includes(activeProject.id)
                ? activeProject.id
                : row.reportedIn[0]!,
            )
          : undefined);
      const record = row.active ?? row.base;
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
    const pluginRow = (plugin: { readonly id: string; readonly name?: string | undefined }) => {
      const row = plugins.get(plugin.id) ?? { id: plugin.id, reportedIn: [] };
      row.name ??= plugin.name;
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
      const owner =
        row.machineEnabled !== undefined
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
  const read = <A>(operation: Effect.Effect<A, PlatformError>) =>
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
