import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
} from "@t3tools/contracts/project";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  isBotProfileProblem,
  parseBotProfile,
  readThreadPointer,
  scopeWorkflowsToWorkspace,
  sortTeam,
  teamState,
  type Bot,
  type FileRead,
  type TeamState,
  type ThreadPointerRead,
} from "../botTeam.ts";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  listedWorkflowRuns,
  type WorkflowRunNode,
} from "../workflows.ts";
import { roomDraftKey } from "./jeonguDrafts.ts";
import { describeCheckout, labelledProjects, type ProjectGroup } from "./projectGrouping.ts";
import { awaitAtomResult, executeAtomQuery } from "./runtime.ts";

/** A bot as its list shows it; `picture` is a data URL, or null when it has none or none was read. */
export interface TeamBot extends ThreadPointerRead {
  readonly kind: "bot";
  readonly bot: Bot;
  readonly picture: string | null;
}

/** A bot folder whose profile cannot be read or is not valid; `parseBotProfile` says which field. */
export interface TeamProblem {
  readonly kind: "problem";
  readonly file: string;
}

export type TeamMember = TeamBot | TeamProblem;

/** Where a team lives: a project's workspace on one environment. */
export interface TeamPlace {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

/**
 * Where the team folders are read from: the environment's project files on the app's registry,
 * or a test's own atoms.
 */
export interface TeamFiles {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly readFile: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectReadFileInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, unknown>>;
  readonly listEntries: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectListEntriesInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<ProjectListEntriesResult, Error>>;
  /** For a client that shows initials instead, so it does not fetch every picture file. */
  readonly skipPictures?: boolean;
}

/** A picture is an SVG file in the bot's own folder: `readFile` returns text only. */
const PICTURE_FILE = /^[\w.-]+\.svg$/;

async function readText(
  files: TeamFiles,
  place: TeamPlace,
  relativePath: string,
): Promise<FileRead> {
  const result = await executeAtomQuery(
    files.registry,
    files.readFile({
      environmentId: place.environmentId,
      input: { cwd: place.cwd, relativePath, allowMissing: true },
    }),
    { label: "Read a bot's file", reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure" || result.value.truncated) return { state: "unreadable" };
  if (result.value.exists === false) return { state: "missing" };
  return { state: "read", contents: result.value.contents };
}

async function loadMember(
  files: TeamFiles,
  place: TeamPlace,
  folder: string,
): Promise<TeamMember | null> {
  const file = `${folder}/profile.json`;
  const profile = await readText(files, place, file);
  if (profile.state === "missing") return null;
  if (profile.state === "unreadable") return { kind: "problem", file };
  const bot = parseBotProfile(profile.contents, file);
  if (isBotProfileProblem(bot)) return { kind: "problem", file };
  const [thread, picture] = await Promise.all([
    readText(files, place, `${folder}/thread.json`),
    files.skipPictures !== true && PICTURE_FILE.test(bot.picture)
      ? readText(files, place, `${folder}/${bot.picture}`)
      : Promise.resolve<FileRead>({ state: "missing" }),
  ]);
  return {
    kind: "bot",
    bot,
    ...readThreadPointer(thread),
    picture:
      picture.state === "read"
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(picture.contents)}`
        : null,
  };
}

/**
 * The folders in `team/`. The server fails alike for a missing and an unreadable folder, so none
 * is the answer only when the project's own listing loads and has no `team` folder.
 */
export const listTeamFolders = Effect.fn("team.listTeamFolders")(function* (
  files: TeamFiles,
  { environmentId, cwd }: TeamPlace,
) {
  const list = (directoryPath: string) =>
    awaitAtomResult(
      files.registry,
      files.listEntries({ environmentId, input: { cwd, directoryPath } }),
      { refresh: true },
    ).pipe(Effect.map(({ entries }) => entries.filter((entry) => entry.kind === "directory")));
  const folders = yield* list("team").pipe(
    Effect.catch((failure) =>
      Effect.flatMap(list(""), (roots) =>
        roots.some((entry) => entry.path === "team") ? Effect.fail(failure) : Effect.succeed([]),
      ),
    ),
  );
  return folders.filter((entry) => entry.ignored !== true).map((entry) => entry.path);
});

/**
 * The project's bots from `team/<bot>/profile.json`, the primary bot first, then folders whose
 * profile cannot be shown.
 */
async function loadProjectTeam(
  files: TeamFiles,
  place: TeamPlace,
  folders: ReadonlyArray<string>,
): Promise<ReadonlyArray<TeamMember>> {
  const members = await Promise.all(folders.map((folder) => loadMember(files, place, folder)));
  const bots = sortTeam(
    members.flatMap((member) =>
      member?.kind === "bot"
        ? [{ id: member.bot.id, primary: member.bot.primary, order: member.bot.order, member }]
        : [],
    ),
  ).map((each) => each.member);
  const problems = members
    .flatMap((member) => (member?.kind === "problem" ? [member] : []))
    .sort((a, b) => a.file.localeCompare(b.file));
  return [...bots, ...problems];
}

const makeProjectTeamAtoms = (files: TeamFiles) =>
  Atom.family((key: string) => {
    const split = key.indexOf("\n");
    const place: TeamPlace = {
      environmentId: EnvironmentId.make(key.slice(0, split)),
      cwd: key.slice(split + 1),
    };
    return Atom.make(
      listTeamFolders(files, place).pipe(
        Effect.flatMap((folders) => Effect.promise(() => loadProjectTeam(files, place, folders))),
      ),
    );
  });

const projectTeamAtomsByFiles = new WeakMap<TeamFiles, ReturnType<typeof makeProjectTeamAtoms>>();

/** The project's team. Each read of the atom asks for every file again. */
export function projectTeamAtom(files: TeamFiles, place: TeamPlace) {
  let family = projectTeamAtomsByFiles.get(files);
  if (family === undefined) {
    family = makeProjectTeamAtoms(files);
    projectTeamAtomsByFiles.set(files, family);
  }
  return family(`${place.environmentId}\n${place.cwd}`);
}

/** One project on one computer, named so that no two read alike. */
export interface BotProject {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly label: string;
}

/** The open projects of these computers. Two with one name stay two entries, never merged. */
export function botProjects(input: {
  readonly projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly title: string;
    readonly archivedAt?: unknown;
    readonly isScratch?: boolean | undefined;
  }>;
  readonly groups: ReadonlyArray<ProjectGroup>;
  readonly environmentIds: ReadonlySet<EnvironmentId>;
  readonly environmentLabel: (environmentId: EnvironmentId) => string | undefined;
}): ReadonlyArray<BotProject> {
  const { environmentLabel } = input;
  const known = labelledProjects(input.groups, environmentLabel);
  return input.projects
    .filter(
      (project) =>
        input.environmentIds.has(project.environmentId) &&
        project.isScratch !== true &&
        project.archivedAt == null,
    )
    .map(({ environmentId, id: projectId, workspaceRoot, title }) => ({
      key: roomDraftKey({ environmentId, projectId, workspaceRoot }),
      environmentId,
      projectId,
      workspaceRoot,
      title,
      label: describeCheckout(known, environmentId, workspaceRoot, environmentLabel(environmentId)),
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** One project's bots as a list shows them. The last bots found stay while they are read again. */
export interface BotSection {
  readonly project: BotProject;
  readonly members: ReadonlyArray<TeamMember>;
  /** Why the last read failed. `members` may then be out of date, and so may their chats. */
  readonly failure: Cause.Cause<unknown> | null;
  readonly refreshing: boolean;
  /** False until the first read ends, so an unread project is not taken for an empty one. */
  readonly loaded: boolean;
}

const makeBotSectionsAtoms = (files: TeamFiles) =>
  Atom.family((key: string) =>
    Atom.make((get) =>
      (JSON.parse(key) as ReadonlyArray<BotProject>).map((project): BotSection => {
        const { environmentId, workspaceRoot: cwd } = project;
        const result = get(projectTeamAtom(files, { environmentId, cwd }));
        return {
          project,
          members: AsyncResult.getOrElse(result, () => []),
          failure: AsyncResult.isFailure(result) ? result.cause : null,
          refreshing: result.waiting,
          loaded: !AsyncResult.isInitial(result),
        };
      }),
    ),
  );

const botSectionsAtomsByFiles = new WeakMap<TeamFiles, ReturnType<typeof makeBotSectionsAtoms>>();

/** The bots of each of these projects. `refreshBotSections` reads them again. */
export function botSectionsAtom(files: TeamFiles, projects: ReadonlyArray<BotProject>) {
  let family = botSectionsAtomsByFiles.get(files);
  if (family === undefined) {
    family = makeBotSectionsAtoms(files);
    botSectionsAtomsByFiles.set(files, family);
  }
  return family(JSON.stringify(projects));
}

export function refreshBotSections(files: TeamFiles, projects: ReadonlyArray<BotProject>): void {
  for (const { environmentId, workspaceRoot: cwd } of projects)
    files.registry.refresh(projectTeamAtom(files, { environmentId, cwd }));
}

/** The runs a bot's state may be read from. A list that failed is not one, even with old runs. */
export const usableRuns = (
  live: AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown> | undefined,
): WorkflowRunsSnapshot | null =>
  live !== undefined && AsyncResult.isSuccess(live) ? live.value : null;

/** What a bot is doing in its project. Null without its runs, so nothing reads as idle by mistake. */
export function botStatus(
  bot: Pick<Bot, "id">,
  live: WorkflowRunsSnapshot | null,
  workspaceRoot: string,
): TeamState | null {
  if (live === null) return null;
  const { runs, questions } = scopeWorkflowsToWorkspace(live.runs, live.questions, workspaceRoot);
  return teamState(bot, runs, questions);
}

const RECENT_RUNS = 20;

/** The latest of its project's runs that a bot had a part in, newest first. */
export function recentBotRuns(
  bot: Pick<Bot, "id">,
  live: WorkflowRunsSnapshot,
  workspaceRoot: string,
): ReadonlyArray<WorkflowRunNode> {
  const { runs } = scopeWorkflowsToWorkspace(live.runs, [], workspaceRoot);
  const own = new Set(
    runs
      .filter(({ tags }) => tags?.includes(`bot:${bot.id}`) || tags?.includes(`now:${bot.id}`))
      .map((run) => run.runId),
  );
  const listed = listedWorkflowRuns(live.runs, false).runs;
  return allWorkflowRunNodes(groupWorkflowRuns([], listed, live.questions))
    .filter(({ run }) => own.has(run.runId))
    .sort((left, right) => right.run.startedAt.localeCompare(left.run.startedAt))
    .slice(0, RECENT_RUNS);
}
