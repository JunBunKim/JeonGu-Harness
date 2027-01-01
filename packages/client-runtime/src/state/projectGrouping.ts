import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { SidebarProjectGroupingMode, ClientSettings } from "@t3tools/contracts/settings";
import {
  isUncPath,
  isWindowsAbsolutePath,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { normalizeProjectPathForComparison, preferredPathSeparator } from "./projects.ts";
import { scratchProjectDefaultLabel } from "./scratchProjectTitle.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const SCRATCH_PROJECT_SCOPE_KEY = "\0no-project";

export interface ProjectGroupingSettings {
  readonly sidebarProjectGroupingMode: SidebarProjectGroupingMode;
  readonly sidebarProjectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
}

export type ProjectGroupingMode = SidebarProjectGroupingMode;

export function selectProjectGroupingSettings(settings: ClientSettings): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  };
}

function uniqueNonEmptyValues(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function deriveRepositoryRelativeProjectPath(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): string | null {
  const rootPath = project.repositoryIdentity?.rootPath?.trim();
  if (!rootPath) {
    return null;
  }

  const normalizedProjectPath = normalizeProjectPathForComparison(project.workspaceRoot);
  // Git for Windows reports UNC roots as `//server/share`; fold that to the backslash form only
  // for a UNC project path, so POSIX `//` roots and incomplete `//host` roots stay as-is.
  const normalizedRootPath = normalizeProjectPathForComparison(
    isUncPath(normalizedProjectPath) && /^\/\/[^/\\]+\/[^/\\]+/.test(rootPath)
      ? `\\\\${rootPath.slice(2)}`
      : rootPath,
  );
  if (normalizedProjectPath.length === 0 || normalizedRootPath.length === 0) {
    return null;
  }

  if (normalizedProjectPath === normalizedRootPath) {
    return "";
  }

  const separator = preferredPathSeparator(normalizedRootPath);
  // A volume root such as `/` or `d:\` already ends with its separator.
  const rootPrefix = normalizedRootPath.endsWith(separator)
    ? normalizedRootPath
    : `${normalizedRootPath}${separator}`;
  if (!normalizedProjectPath.startsWith(rootPrefix)) {
    return null;
  }

  const relativePath = normalizedProjectPath.slice(rootPrefix.length);
  return separator === "\\" ? relativePath.replaceAll("\\", "/") : relativePath;
}

/** The project's workspace root is its repository's git top-level, not a sub-folder. */
export function isRepositoryRootProject(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): boolean {
  return deriveRepositoryRelativeProjectPath(project) === "";
}

type RepositoryFolderProject = Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">;

/** The folder as its machine spells it: Windows paths are compared lowercased. */
function repositoryFolderSpelling(project: RepositoryFolderProject, folder: string): string {
  return folder === ""
    ? folder
    : normalizeProjectPathForDispatch(project.workspaceRoot)
        .slice(-folder.length)
        .replaceAll("\\", "/");
}

/**
 * Ranks a candidate against `project`'s folder inside its repository: 2 for the same folder, 1 for
 * one that differs only in letter case next to a Windows machine, which has no case, 0 otherwise.
 * Null when `project`'s folder is unknown.
 */
function repositoryFolderMatcher(project: RepositoryFolderProject) {
  const folder = deriveRepositoryRelativeProjectPath(project);
  if (folder === null) return null;
  const windows = isWindowsAbsolutePath(project.workspaceRoot.trim());
  const folded = folder.toLowerCase();
  const spelling = windows ? repositoryFolderSpelling(project, folder) : folder;
  return (candidate: RepositoryFolderProject): 0 | 1 | 2 => {
    const other = deriveRepositoryRelativeProjectPath(candidate);
    if (other === null) return 0;
    const otherWindows = isWindowsAbsolutePath(candidate.workspaceRoot.trim());
    if (!windows && !otherWindows) return other === folder ? 2 : 0;
    if (other.toLowerCase() !== folded) return 0;
    return (otherWindows ? repositoryFolderSpelling(candidate, other) : other) === spelling ? 2 : 1;
  };
}

/**
 * The open candidate in `project`'s repository at the same folder inside it, if there is one. A
 * folder spelled the same comes before one a Windows machine matches in another letter case.
 */
export function findSameRepositoryFolderProject<
  TProject extends RepositoryFolderProject & Pick<EnvironmentProject, "archivedAt">,
>(project: RepositoryFolderProject, candidates: ReadonlyArray<TProject>): TProject | undefined {
  const repositoryKey = project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity)
    : null;
  const rankFolder = repositoryKey === null ? null : repositoryFolderMatcher(project);
  if (rankFolder === null) return undefined;
  let caseless: TProject | undefined;
  for (const candidate of candidates) {
    if (
      !isPickableProjectMember(candidate) ||
      candidate.repositoryIdentity == null ||
      repositoryGroupingKeyOf(candidate.repositoryIdentity) !== repositoryKey
    )
      continue;
    const rank = rankFolder(candidate);
    if (rank === 2) return candidate;
    if (rank === 1) caseless ??= candidate;
  }
  return caseless;
}

/** A group's default checkout for new threads: its repository root, else its first member. */
export function selectGroupDefaultProject<
  TProject extends Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
>(projects: ReadonlyArray<TProject>): TProject | undefined {
  if (projects.length < 2) return projects[0];
  return projects.find(isRepositoryRootProject) ?? projects[0];
}

/**
 * The members a group's icon falls back to, in order, when its representative has no icon.
 * A repository root often has none while a project nested in it does.
 */
export function groupIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(members: ReadonlyArray<TProject>, representative: Pick<TProject, "environmentId" | "id">) {
  return members.filter(
    (member) =>
      member.environmentId !== representative.environmentId || member.id !== representative.id,
  );
}

/**
 * The members whose icons a checkout's rows fall back to, in the order its group's own row tries
 * them: the representative first, then the rest, never the checkout itself.
 */
/** Whether two fallback lists name the same projects in order, so a rebuilt list need not re-render. */
export function sameProjects<TProject>(
  left: ReadonlyArray<TProject> | undefined,
  right: ReadonlyArray<TProject> | undefined,
) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((project, index) => project === right[index]);
}

export function memberIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(
  members: ReadonlyArray<TProject>,
  representative: Pick<TProject, "environmentId" | "id">,
  member: Pick<TProject, "environmentId" | "id">,
) {
  const others = groupIconFallbacks(members, member);
  const first = others.find(
    (candidate) =>
      candidate.environmentId === representative.environmentId &&
      candidate.id === representative.id,
  );
  return first ? [first, ...others.filter((candidate) => candidate !== first)] : others;
}

export function derivePhysicalProjectKeyFromPath(environmentId: string, cwd: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(cwd)}`;
}

export function derivePhysicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKeyFromPath(project.environmentId, project.workspaceRoot);
}

function deriveProjectGroupingOverrideKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKey(project);
}

export function getProjectOrderKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKey(project);
}

function resolveProjectGroupingMode(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
  settings: ProjectGroupingSettings,
): SidebarProjectGroupingMode {
  return (
    settings.sidebarProjectGroupingOverrides?.[deriveProjectGroupingOverrideKey(project)] ??
    settings.sidebarProjectGroupingMode
  );
}

function deriveRepositoryScopedKey(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
  groupingMode: SidebarProjectGroupingMode,
): string | null {
  const canonicalKey = project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity)
    : null;
  // A NUL reserves the scratch key namespace outside valid repository identities.
  if (!canonicalKey || canonicalKey.includes("\0")) {
    return null;
  }

  if (groupingMode === "repository") {
    return canonicalKey;
  }

  const relativeProjectPath = deriveRepositoryRelativeProjectPath(project);
  if (relativeProjectPath === null) {
    return canonicalKey;
  }

  return relativeProjectPath.length === 0
    ? canonicalKey
    : `${canonicalKey}::${relativeProjectPath}`;
}

function deriveLogicalProjectKey(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  options?: {
    readonly groupingMode?: SidebarProjectGroupingMode;
    readonly groupScratchProjects?: boolean;
  },
): string {
  if (options?.groupScratchProjects && project.isScratch) return SCRATCH_PROJECT_SCOPE_KEY;
  const groupingMode = options?.groupingMode ?? "repository";
  if (groupingMode === "separate") {
    return derivePhysicalProjectKey(project);
  }

  return (
    deriveRepositoryScopedKey(project, groupingMode) ??
    derivePhysicalProjectKey(project) ??
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id))
  );
}

export function deriveLogicalProjectKeyFromSettings(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  settings: ProjectGroupingSettings,
  options?: { readonly groupScratchProjects?: boolean },
): string {
  return deriveLogicalProjectKey(project, {
    groupingMode: resolveProjectGroupingMode(project, settings),
    groupScratchProjects: options?.groupScratchProjects ?? false,
  });
}

/**
 * The checkout a new thread in `project`'s group starts in on its environment: the group's root.
 * Pass every project, archived ones too: one can hold the folder of an older registration.
 */
export function resolveGroupDefaultProject<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
): TProject {
  return (
    resolveGroupCheckouts(project, projects, settings).find(
      ({ identitySource, winner }) =>
        winner.environmentId === project.environmentId &&
        isPickableProjectMember(winner) &&
        isRepositoryRootProject(identitySource),
    )?.winner ?? project
  );
}

/**
 * `project`'s group on each machine that has an open checkout of it: `project` on its own machine
 * and the machine's first checkout elsewhere. With `sameFolder`, for an unsent chat that may move
 * there, a checkout at `project`'s folder of the repository comes before that first one.
 * Pass every project, archived ones too: one can hold the folder of an older registration.
 */
export function selectGroupProjectPerEnvironment<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
  options: { readonly sameFolder: boolean },
): TProject[] {
  const rankFolder = options.sameFolder ? repositoryFolderMatcher(project) : null;
  const picked = new Map<EnvironmentId, { readonly project: TProject; readonly rank: number }>([
    [project.environmentId, { project, rank: 2 }],
  ]);
  const settled = new Set<EnvironmentId>([project.environmentId]);
  for (const { identitySource, winner } of resolveGroupCheckouts(project, projects, settings)) {
    if (settled.has(winner.environmentId) || !isPickableProjectMember(winner)) continue;
    const rank = rankFolder === null ? 2 : rankFolder(identitySource);
    const current = picked.get(winner.environmentId);
    if (current === undefined || rank > current.rank) {
      picked.set(winner.environmentId, { project: winner, rank });
    }
    if (rank === 2) settled.add(winner.environmentId);
  }
  return Array.from(picked.values(), (entry) => entry.project);
}

export function resolveScratchProjectScopeKey(
  key: string | null,
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
    >
  >,
  settings: ProjectGroupingSettings = {
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  },
): string | null {
  if (key === null || key === SCRATCH_PROJECT_SCOPE_KEY) return key;
  if (
    projects.some(
      (project) =>
        deriveLogicalProjectKeyFromSettings(project, settings, { groupScratchProjects: true }) ===
        key,
    )
  ) {
    return key;
  }
  return projects.some((project) => {
    if (!project.isScratch) return false;
    const mode = resolveProjectGroupingMode(project, settings);
    return (
      derivePhysicalProjectKey(project) === key ||
      (mode !== "separate" && deriveRepositoryScopedKey(project, mode) === key)
    );
  })
    ? SCRATCH_PROJECT_SCOPE_KEY
    : key;
}

export function isSubfolderOfRepositoryGroup(
  groupKey: string,
  member: Pick<EnvironmentProject, "repositoryIdentity" | "workspaceRoot">,
): boolean {
  return (
    member.repositoryIdentity != null &&
    groupKey === repositoryGroupingKeyOf(member.repositoryIdentity) &&
    Boolean(deriveRepositoryRelativeProjectPath(member))
  );
}

/** Each checkout's name in a thread row: its group's, except a subfolder, which keeps its own title. */
export function projectDisplayNamesByKey(
  projects: ReadonlyArray<EnvironmentProject>,
  groups: ReadonlyArray<Pick<ProjectGroup, "key" | "label" | "memberProjectRefs">>,
): ReadonlyMap<string, string> {
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  return new Map(
    groups.flatMap((group) =>
      group.memberProjectRefs.map((ref) => {
        const key = `${ref.environmentId}:${ref.projectId}` as const;
        const project = projectByKey.get(key);
        return [
          key,
          project && isSubfolderOfRepositoryGroup(group.key, project) ? project.title : group.label,
        ] as const;
      }),
    ),
  );
}

function singleGroupRenameTitle(
  groupKey: string,
  members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >,
): string | null {
  // A rename reaches only the checkouts that exist at that moment; one added later, on any
  // environment, still has its folder title. A renamed subfolder doesn't name the repository.
  const renamedTitles = uniqueNonEmptyValues(
    members
      .filter(
        (member) =>
          member.hasCustomTitle === true && !isSubfolderOfRepositoryGroup(groupKey, member),
      )
      .map((member) => member.title),
  );
  return renamedTitles.length === 1 ? renamedTitles[0]! : null;
}

export function deriveProjectGroupLabel(input: {
  readonly groupKey: string;
  readonly representative: Pick<EnvironmentProject, "title" | "repositoryIdentity">;
  readonly members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >;
}): string {
  const renamedTitle = singleGroupRenameTitle(input.groupKey, input.members);
  if (renamedTitle !== null) {
    return renamedTitle;
  }
  // A subfolder group is named for its folder, never for the repository around it.
  if (
    input.members.some(
      ({ repositoryIdentity }) =>
        repositoryIdentity != null &&
        input.groupKey.startsWith(`${repositoryGroupingKeyOf(repositoryIdentity)}::`),
    )
  ) {
    return input.representative.title;
  }
  const sharedTitles = uniqueNonEmptyValues(input.members.map((member) => member.title));
  const sharedDisplayNames = uniqueNonEmptyValues(
    input.members.map((member) =>
      member.repositoryIdentity ? repositoryGroupingDisplayNameOf(member.repositoryIdentity) : null,
    ),
  );
  const sharedRepositoryNames = uniqueNonEmptyValues(
    input.members.map((member) => member.repositoryIdentity?.name),
  );
  const sharedTitle = sharedTitles[0];
  if (
    sharedTitles.length === 1 &&
    sharedTitle !== undefined &&
    (input.members.some((member) => member.hasCustomTitle === true) ||
      (!sharedDisplayNames.includes(sharedTitle) && !sharedRepositoryNames.includes(sharedTitle)))
  ) {
    return sharedTitle;
  }
  if (sharedDisplayNames.length === 1) {
    return sharedDisplayNames[0]!;
  }

  if (sharedRepositoryNames.length === 1) {
    return sharedRepositoryNames[0]!;
  }

  // A whole-repository group is named for the repository, not one member's folder:
  // clones can disagree on its casing.
  const representativeIdentity = input.representative.repositoryIdentity;
  if (
    representativeIdentity &&
    input.groupKey === repositoryGroupingKeyOf(representativeIdentity)
  ) {
    return (
      repositoryGroupingDisplayNameOf(representativeIdentity) ??
      representativeIdentity.name ??
      input.representative.title
    );
  }
  return input.representative.title;
}

export interface ProjectGroupMember<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly project: TProject;
}

export interface ProjectGroup<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly key: string;
  readonly label: string;
  readonly representative: TProject;
  readonly members: ReadonlyArray<ProjectGroupMember<TProject>>;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  /** Clients write every member together. When members still disagree, the project stays visible. */
  readonly pinned: boolean;
  readonly archived: boolean;
}

/** The groups a project picker offers: archived groups left out, pinned ones first. */
export function pickableProjectGroups<
  TGroup extends { readonly pinned: boolean; readonly archived: boolean },
>(groups: ReadonlyArray<TGroup>): TGroup[] {
  const open = groups.filter((group) => !group.archived);
  return [...open.filter((group) => group.pinned), ...open.filter((group) => !group.pinned)];
}

export function isPickableProjectMember(member: Pick<EnvironmentProject, "archivedAt">): boolean {
  return member.archivedAt == null;
}

/** Whether a thread can move to this project. Its own project counts only from a worktree. */
export function isMoveThreadTarget(
  project: Pick<EnvironmentProject, "id" | "environmentId" | "archivedAt">,
  environmentId: EnvironmentId,
  thread: Pick<EnvironmentThreadShell, "projectId" | "worktreePath"> | null | undefined,
): boolean {
  return (
    project.environmentId === environmentId &&
    isPickableProjectMember(project) &&
    (project.id !== thread?.projectId || thread.worktreePath !== null)
  );
}

function projectFreshnessTime(project: EnvironmentProject): number {
  const updatedAtTime = Date.parse(project.updatedAt);
  if (Number.isFinite(updatedAtTime)) {
    return updatedAtTime;
  }
  const createdAtTime = Date.parse(project.createdAt);
  return Number.isFinite(createdAtTime) ? createdAtTime : 0;
}

function shouldReplacePhysicalProjectWinner<TProject extends EnvironmentProject>(
  existing: TProject,
  candidate: TProject,
): boolean {
  const freshnessDelta = projectFreshnessTime(candidate) - projectFreshnessTime(existing);
  return freshnessDelta > 0 || (freshnessDelta === 0 && candidate.id > existing.id);
}

function selectProjectIdentitySource<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  winner: TProject,
): TProject {
  if (winner.repositoryIdentity !== null) {
    return winner;
  }

  let freshestIdentifiedProject: TProject | null = null;
  for (const project of projects) {
    if (project.repositoryIdentity === null) {
      continue;
    }
    if (
      freshestIdentifiedProject === null ||
      shouldReplacePhysicalProjectWinner(freshestIdentifiedProject, project)
    ) {
      freshestIdentifiedProject = project;
    }
  }
  return freshestIdentifiedProject ?? winner;
}

interface ResolvedPhysicalProject<TProject extends EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly winner: TProject;
  readonly identitySource: TProject;
  readonly logicalKey: string;
}

function resolvePhysicalProjects<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
  groupScratchProjects = false,
): Map<string, ResolvedPhysicalProject<TProject>> {
  const projectsByPhysicalKey = new Map<string, TProject[]>();
  for (const project of projects) {
    const physicalProjectKey = derivePhysicalProjectKey(project);
    const existing = projectsByPhysicalKey.get(physicalProjectKey);
    if (existing) {
      existing.push(project);
    } else {
      projectsByPhysicalKey.set(physicalProjectKey, [project]);
    }
  }

  const resolved = new Map<string, ResolvedPhysicalProject<TProject>>();
  for (const [physicalProjectKey, physicalProjects] of projectsByPhysicalKey) {
    const winner = physicalProjects.reduce((current, candidate) =>
      shouldReplacePhysicalProjectWinner(current, candidate) ? candidate : current,
    );
    const identitySource = selectProjectIdentitySource(physicalProjects, winner);
    const logicalKey = deriveLogicalProjectKey(identitySource, {
      groupingMode: resolveProjectGroupingMode(winner, settings),
      groupScratchProjects,
    });
    resolved.set(physicalProjectKey, { physicalProjectKey, winner, identitySource, logicalKey });
  }
  return resolved;
}

// One per project list, for the settings asked last, so asking about each of its projects or on
// every render does not resolve the whole list again.
const resolvedProjectLists = new WeakMap<
  ReadonlyArray<EnvironmentProject>,
  ProjectGroupingSettings & {
    readonly byFolder: ReadonlyMap<string, ResolvedPhysicalProject<EnvironmentProject>>;
  }
>();

function resolveGroupCheckouts<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
): ReadonlyArray<ResolvedPhysicalProject<TProject>> {
  const { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides } = settings;
  let list = resolvedProjectLists.get(projects);
  if (
    list?.sidebarProjectGroupingMode !== sidebarProjectGroupingMode ||
    list.sidebarProjectGroupingOverrides !== sidebarProjectGroupingOverrides
  ) {
    const byFolder = resolvePhysicalProjects(projects, settings);
    list = { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides, byFolder };
    resolvedProjectLists.set(projects, list);
  }
  const byFolder = list.byFolder as ReadonlyMap<string, ResolvedPhysicalProject<TProject>>;
  const groupKey =
    byFolder.get(derivePhysicalProjectKey(project))?.logicalKey ??
    deriveLogicalProjectKeyFromSettings(project, settings);
  return [...byFolder.values()].filter(({ logicalKey }) => logicalKey === groupKey);
}

/**
 * The checkouts of `project`'s group: the same `members` as `buildProjectGroups`, one for each
 * folder. Use this to choose where work goes. A registration's own key can still name a project
 * whose folder a newer registration has given to another.
 */
export function resolveProjectCheckouts<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
): ReadonlyArray<TProject> {
  return resolveGroupCheckouts(project, projects, settings).map(({ winner }) => winner);
}

function memberWithResolvedIdentity<TProject extends EnvironmentProject>(
  entry: ResolvedPhysicalProject<TProject>,
): Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot"> {
  return {
    title: entry.winner.title,
    hasCustomTitle: entry.winner.hasCustomTitle,
    repositoryIdentity: entry.identitySource.repositoryIdentity,
    workspaceRoot: entry.winner.workspaceRoot,
  };
}

export function buildProjectGroups<TProject extends EnvironmentProject>(
  input: {
    readonly projects: ReadonlyArray<TProject>;
    readonly settings: ProjectGroupingSettings;
    readonly preferredEnvironmentId?: EnvironmentId | null;
    readonly groupScratchProjects?: boolean;
  },
  resolve: M = mSource,
): ReadonlyArray<ProjectGroup<TProject>> {
  const resolvedPhysicalProjects = resolvePhysicalProjects(
    input.projects,
    input.settings,
    input.groupScratchProjects ?? false,
  );
  const groupedMembers = new Map<string, ResolvedPhysicalProject<TProject>[]>();
  for (const entry of resolvedPhysicalProjects.values()) {
    const existing = groupedMembers.get(entry.logicalKey);
    if (existing) {
      existing.push(entry);
    } else {
      groupedMembers.set(entry.logicalKey, [entry]);
    }
  }

  const projectRefsByLogicalKey = new Map<string, ScopedProjectRef[]>();
  const seenProjectRefs = new Set<string>();
  for (const project of input.projects) {
    const physicalProjectKey = derivePhysicalProjectKey(project);
    const logicalKey =
      resolvedPhysicalProjects.get(physicalProjectKey)?.logicalKey ??
      deriveLogicalProjectKeyFromSettings(project, input.settings, {
        groupScratchProjects: input.groupScratchProjects ?? false,
      });
    const projectRefKey = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
    if (seenProjectRefs.has(projectRefKey)) continue;
    seenProjectRefs.add(projectRefKey);
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const existing = projectRefsByLogicalKey.get(logicalKey);
    if (existing) {
      existing.push(projectRef);
    } else {
      projectRefsByLogicalKey.set(logicalKey, [projectRef]);
    }
  }

  const preferredEnvironmentId = input.preferredEnvironmentId ?? null;
  return Array.from(groupedMembers, ([key, entries]) => {
    const members: ProjectGroupMember<TProject>[] = entries.map(
      ({ physicalProjectKey, winner }) => ({
        physicalProjectKey,
        project: winner,
      }),
    );
    const projects = entries.map((entry) => entry.winner);
    const pickableProjects = projects.filter(isPickableProjectMember);
    const candidates = pickableProjects.length > 0 ? pickableProjects : projects;
    const representative =
      (preferredEnvironmentId
        ? selectGroupDefaultProject(
            candidates.filter((project) => project.environmentId === preferredEnvironmentId),
          )
        : undefined) ?? selectGroupDefaultProject(candidates)!;
    return {
      key,
      label:
        (input.groupScratchProjects && representative.isScratch
          ? resolve(msg("No project"))
          : scratchProjectDefaultLabel(representative, resolve)) ??
        (members.length > 1
          ? deriveProjectGroupLabel({
              groupKey: key,
              representative,
              members: entries.map(memberWithResolvedIdentity),
            })
          : representative.title),
      representative,
      members,
      memberProjectRefs: projectRefsByLogicalKey.get(key) ?? [],
      pinned: members.some((member) => member.project.pinnedAt != null),
      archived: pickableProjects.length === 0,
    };
  });
}

type ProjectGroupOrder = ReadonlyArray<{
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly pinned: boolean;
  readonly archived: boolean;
}>;

/** Whether two group orders rank every project the same, for atoms that recompute on each shell update. */
export function sameProjectGroupOrder(previous: ProjectGroupOrder, next: ProjectGroupOrder) {
  return (
    previous.length === next.length &&
    previous.every((group, index) => {
      const other = next[index]!;
      return (
        group.pinned === other.pinned &&
        group.archived === other.archived &&
        group.memberProjectRefs.length === other.memberProjectRefs.length &&
        group.memberProjectRefs.every(
          (ref, member) =>
            ref.environmentId === other.memberProjectRefs[member]!.environmentId &&
            ref.projectId === other.memberProjectRefs[member]!.projectId,
        )
      );
    })
  );
}

export function sortProjectsByGroupOrder<
  TProject extends { readonly id: string; readonly environmentId: string },
>(
  projects: ReadonlyArray<TProject>,
  groups: ReadonlyArray<{
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly pinned: boolean;
    readonly archived: boolean;
  }>,
): TProject[] {
  const rankByProject = new Map<string, number>();
  pickableProjectGroups(groups).forEach((group, rank) => {
    for (const ref of group.memberProjectRefs) {
      const key = `${ref.environmentId}\0${ref.projectId}`;
      if (!rankByProject.has(key)) rankByProject.set(key, rank);
    }
  });
  const rankOf = (project: TProject) =>
    rankByProject.get(`${project.environmentId}\0${project.id}`) ?? groups.length;
  return projects
    .map((project) => ({ project, rank: rankOf(project) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ project }) => project);
}

export function resolveProjectDisplayTitle(
  project: EnvironmentProject,
  projects: ReadonlyArray<EnvironmentProject>,
  settings: ProjectGroupingSettings,
): string {
  if (project.hasCustomTitle === true || project.isScratch || projects.length <= 1) {
    return project.title;
  }
  const resolved = resolvePhysicalProjects(projects, settings);
  const target = resolved.get(derivePhysicalProjectKey(project));
  if (!target || isSubfolderOfRepositoryGroup(target.logicalKey, target.identitySource)) {
    return project.title;
  }
  const groupMembers: Array<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  > = [];
  for (const entry of resolved.values()) {
    if (entry.logicalKey !== target.logicalKey) continue;
    groupMembers.push(memberWithResolvedIdentity(entry));
  }
  if (groupMembers.length <= 1) {
    return project.title;
  }
  return singleGroupRenameTitle(target.logicalKey, groupMembers) ?? project.title;
}

export interface LabelledProject {
  readonly projectKey: string;
  readonly displayName: string;
  readonly archived: boolean;
  readonly isScratch?: boolean | undefined;
  readonly memberProjects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> & {
      readonly environmentLabel?: string | null | undefined;
      readonly archivedAt?: string | null | undefined;
      readonly isScratch?: boolean | undefined;
    }
  >;
}

export interface ProjectLabel {
  readonly name: string;
  /** What tells it from projects with the same name, like `Office PC · acme`. Empty if none has. */
  readonly place: string;
  /** Name and place on one line. No two projects share it. */
  readonly text: string;
  /** Its number among projects with the same name, by project key. Null if none has. */
  readonly number: number | null;
  /** The computer and folder of each checkout, by physical project key. Empty if `place` is. */
  readonly checkoutPlaces: ReadonlyMap<string, string>;
  /**
   * The computer of each checkout, by physical project key. Numbered, like `Desktop #2`, only if
   * another checkout of the project has the same computer name and path.
   */
  readonly computers: ReadonlyMap<string, string>;
}

const foldLabel = (label: string) => label.trim().toLowerCase();

/** `Map.groupBy` by a folded label. The phones' JavaScript engine has no `Map.groupBy`. */
function groupByLabel<T>(items: ReadonlyArray<T>, labelOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const label = foldLabel(labelOf(item));
    const group = groups.get(label);
    if (group) group.push(item);
    else groups.set(label, [item]);
  }
  return groups;
}

/** The shortest trailing part of each folder's path that no other path shares, or null. */
function distinguishingFolders(paths: ReadonlyArray<string>): Array<string | null> {
  const folders = paths.map((path) => {
    const root = normalizeProjectPathForDispatch(path);
    const separator = preferredPathSeparator(root);
    const segments = root.split(separator === "\\" ? /[\\/]+/ : /\/+/);
    if (segments.length > 1 && segments.at(-1) === "") segments.pop();
    return { separator, segments };
  });
  const leaf = folders[0]?.segments.at(-1)?.toLowerCase();
  // Folders with the same name are told apart by what holds them.
  const sameLeaf = folders.every(
    ({ segments }) => segments.length > 1 && segments.at(-1)!.toLowerCase() === leaf,
  );
  const candidates = folders.map(({ separator, segments }) => ({
    separator,
    segments: sameLeaf ? segments.slice(0, -1) : segments,
  }));
  const found = paths.map((): string | null => null);
  const deepest = Math.max(0, ...candidates.map(({ segments }) => segments.length));
  for (let depth = 1; depth <= deepest && found.includes(null); depth += 1) {
    const tails = candidates.map(({ segments }) => segments.slice(-depth).join("/"));
    const uses = groupByLabel(tails, (tail) => tail);
    candidates.forEach(({ separator, segments }, index) => {
      if (found[index] !== null || uses.get(foldLabel(tails[index]!))!.length > 1) return;
      const tail = segments.slice(-depth).join(separator);
      // A bare drive or `/` keeps its separator.
      found[index] = tail === "" || /^[a-z]:$/i.test(tail) ? `${tail}${separator}` : tail;
    });
  }
  return found;
}

type LabelledCheckout = LabelledProject["memberProjects"][number];

const computerName = (checkout: LabelledCheckout) =>
  checkout.environmentLabel?.trim() || checkout.environmentId;

/**
 * Names for the computers that share theirs, by environment id. They are numbered across every
 * project, in id order, so that `Desktop #2` is the same computer wherever it shows.
 */
function numberComputers(projects: ReadonlyArray<LabelledProject>): ReadonlyMap<string, string> {
  const nameById = new Map<string, string>();
  for (const { memberProjects } of projects) {
    for (const checkout of memberProjects) {
      nameById.set(checkout.environmentId, computerName(checkout));
    }
  }
  const byName = groupByLabel([...nameById], ([, name]) => name);
  const numbered = new Map<string, string>();
  for (const computers of byName.values()) {
    if (computers.length < 2) continue;
    let number = 0;
    for (const [id, name] of computers.sort(([left], [right]) => (left < right ? -1 : 1))) {
      // Another computer may really be called `Desktop #1`.
      do number += 1;
      while (byName.has(foldLabel(`${name} #${number}`)));
      numbered.set(id, `${name} #${number}`);
    }
  }
  return numbered;
}

function nameComputers(
  project: LabelledProject,
  numbered: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const byEntry = groupByLabel(
    project.memberProjects.filter((member) => member.archivedAt == null && !member.isScratch),
    (member) =>
      `${computerName(member)}\0${normalizeProjectPathForComparison(member.workspaceRoot)}`,
  );
  return new Map(
    [...byEntry.values()].flatMap((checkouts) =>
      checkouts.map((checkout) => {
        const name = computerName(checkout);
        const shown = checkouts.length > 1 ? (numbered.get(checkout.environmentId) ?? name) : name;
        return [derivePhysicalProjectKey(checkout), shown] as const;
      }),
    ),
  );
}

/**
 * Labels every visible project so that no two read the same. A name only one project has stays as
 * it is. Same-named projects add their computers, then the folder that separates them, and their
 * number when even that matches (two computers with one name and one path).
 */
export function labelProjects(
  projects: ReadonlyArray<LabelledProject>,
): ReadonlyMap<string, ProjectLabel> {
  const byName = groupByLabel(
    projects.filter((project) => !project.archived && !project.isScratch),
    ({ displayName }) => displayName,
  );
  const numbered = numberComputers(projects);
  const labels = new Map<string, ProjectLabel>();
  const taken = new Set<string>();
  for (const [name, [project, rival]] of byName) {
    if (!project || rival) continue;
    taken.add(name);
    labels.set(project.projectKey, {
      name: project.displayName,
      place: "",
      text: project.displayName,
      number: null,
      checkoutPlaces: new Map(),
      computers: nameComputers(project, numbered),
    });
  }
  for (const sameName of byName.values()) {
    if (sameName.length < 2) continue;
    const rivals = [...sameName]
      .sort((left, right) => (left.projectKey < right.projectKey ? -1 : 1))
      .map((project, index) => {
        const checkouts = project.memberProjects
          .filter((member) => member.archivedAt == null && !member.isScratch)
          .map((member) => ({
            key: derivePhysicalProjectKey(member),
            computer: computerName(member),
            path: member.workspaceRoot,
            number: index + 1,
            detail: null as string | null,
          }))
          .sort((left, right) =>
            `${foldLabel(left.computer)}\0${left.key}` <
            `${foldLabel(right.computer)}\0${right.key}`
              ? -1
              : 1,
          );
        const computers = [
          ...new Map(checkouts.map(({ computer }) => [foldLabel(computer), computer])).values(),
        ];
        const where =
          computers.length > 2
            ? `${computers[0]} + ${computers.length - 1} more`
            : computers.join(" + ");
        return { project, number: index + 1, checkouts, where };
      });
    const byComputer = groupByLabel(
      rivals.flatMap(({ checkouts }) => checkouts),
      ({ computer }) => computer,
    );
    for (const checkouts of byComputer.values()) {
      if (checkouts.length < 2) continue;
      const folders = distinguishingFolders(checkouts.map(({ path }) => path));
      const severalProjects = checkouts.some(({ number }) => number !== checkouts[0]!.number);
      checkouts.forEach((checkout, index) => {
        checkout.detail = folders[index] ?? (severalProjects ? `#${checkout.number}` : null);
      });
    }
    const byWhere = groupByLabel(rivals, ({ where }) => where);
    for (const { project, number, checkouts, where } of rivals) {
      const matching = byWhere.get(foldLabel(where))!.length > 1;
      const join = (...parts: Array<string | null | undefined>) =>
        parts.filter(Boolean).join(" · ");
      let place = matching ? join(where, checkouts[0]?.detail) : where;
      const textOf = () => `${project.displayName} (${place})`;
      while (!place || taken.has(foldLabel(textOf()))) place = join(place, `#${number}`);
      taken.add(foldLabel(textOf()));
      const computers = nameComputers(project, numbered);
      labels.set(project.projectKey, {
        name: project.displayName,
        place,
        text: textOf(),
        number,
        checkoutPlaces: new Map(
          checkouts.map(({ key, detail }) => [key, join(computers.get(key), detail)]),
        ),
        computers,
      });
    }
  }
  return labels;
}

/** Where one checkout of a project with a shared name is. Undefined when its name is enough. */
const checkoutPlace = (
  label: ProjectLabel | undefined,
  environmentId: EnvironmentId,
  root: string,
) => label?.checkoutPlaces.get(derivePhysicalProjectKeyFromPath(environmentId, root));

/**
 * The computer of one checkout, told apart from the project's other checkouts. Every screen names
 * it through here. `plainName` shows only if no project has the checkout, like a pin left behind.
 */
const checkoutComputer = (
  label: ProjectLabel | undefined,
  environmentId: EnvironmentId,
  root: string,
  plainName: string,
) => label?.computers.get(derivePhysicalProjectKeyFromPath(environmentId, root)) ?? plainName;

/** Project groups with their computers' names, for `labelProjects`. */
export const labelledProjects = (
  groups: ReadonlyArray<ProjectGroup>,
  environmentLabel: (environmentId: EnvironmentId) => string | null | undefined,
): ReadonlyArray<LabelledProject> =>
  groups.map(({ key, label, archived, representative, members }) => ({
    projectKey: key,
    displayName: label,
    archived,
    isScratch: representative.isScratch,
    memberProjects: members.map(({ project }) => ({
      ...project,
      environmentLabel: environmentLabel(project.environmentId),
    })),
  }));

/**
 * One checkout on one line, like `Site (Office PC · acme)`, for a screen that shows it alone. No
 * two checkouts share it: folders that `computers` names alike add their path. A folder no open
 * project has shows as itself, never under a guessed name.
 */
export function describeCheckout(
  projects: ReadonlyArray<LabelledProject>,
  environmentId: EnvironmentId,
  folder: string,
  environmentLabel: string | null | undefined,
): string {
  const key = derivePhysicalProjectKeyFromPath(environmentId, folder);
  const labels = labelProjects(projects);
  for (const { projectKey, memberProjects } of projects) {
    const label = labels.get(projectKey);
    const checkout = memberProjects.find((member) => derivePhysicalProjectKey(member) === key);
    if (!checkout || !label?.computers.has(key)) continue;
    const root = checkout.workspaceRoot;
    const computer = checkoutComputer(label, environmentId, root, environmentId);
    const alike = groupByLabel([...label.computers.values()], (name) => name);
    const place =
      checkoutPlace(label, environmentId, root) ??
      (alike.get(foldLabel(computer))!.length > 1 ? `${computer} · ${root}` : computer);
    return `${label.name} (${place})`;
  }
  const computer = numberComputers(projects).get(environmentId);
  return `${folder} (${computer ?? (environmentLabel?.trim() || environmentId)})`;
}
