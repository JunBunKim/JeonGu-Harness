import { awaitAtomResult, executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
} from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import {
  isBotProfileProblem,
  parseBotProfile,
  parseThreadPointer,
  sortTeam,
  type Bot,
  type ThreadPointer,
} from "./team.logic";

/** A bot as the sidebar shows it; `picture` is a data URL, or null when it has none. */
export interface TeamBot {
  readonly kind: "bot";
  readonly bot: Bot;
  readonly thread: ThreadPointer;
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
}

export const LIVE_TEAM_FILES: TeamFiles = {
  registry: appAtomRegistry,
  readFile: projectEnvironment.readFile,
  listEntries: projectEnvironment.listEntries,
};

export const TEAM_READ_FAILED = "Could not read this project’s bot team.";
/** How often an open sidebar reads the team folders again, besides on window focus. */
const TEAM_REFRESH_MS = 15_000;
/** A picture is an SVG file in the bot's own folder: `readFile` returns text only. */
const PICTURE_FILE = /^[\w.-]+\.svg$/;

type FileRead =
  | { readonly state: "missing" }
  | { readonly state: "unreadable" }
  | { readonly state: "read"; readonly contents: string };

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
    PICTURE_FILE.test(bot.picture)
      ? readText(files, place, `${folder}/${bot.picture}`)
      : Promise.resolve<FileRead>({ state: "missing" }),
  ]);
  return {
    kind: "bot",
    bot,
    thread: parseThreadPointer(thread.state === "read" ? thread.contents : null),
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

const teamKey = (place: TeamPlace) => `${place.environmentId}\n${place.cwd}`;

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

function projectTeamAtom(files: TeamFiles, key: string) {
  let family = projectTeamAtomsByFiles.get(files);
  if (family === undefined) {
    family = makeProjectTeamAtoms(files);
    projectTeamAtomsByFiles.set(files, family);
  }
  return family(key);
}

/** The project's team query with loading, error, and manual refresh controls. */
export function useProjectTeamQuery(place: TeamPlace, files: TeamFiles = LIVE_TEAM_FILES) {
  const key = teamKey(place);
  const query = useEnvironmentQuery(projectTeamAtom(files, key));
  useLiveRefresh(() => query.refresh(), { key: `team:${key}`, intervalMs: TEAM_REFRESH_MS });
  return {
    members: query.data ?? [],
    /** Only until the first answer, so a refresh never hides what it found. */
    isPending: query.isPending && query.data === null,
    error: query.error && `${TEAM_READ_FAILED} ${query.error}`,
    refresh: query.refresh,
  };
}

/** The project's team, read again every 15 seconds while the window is in use and on focus. */
export function useProjectTeam(
  place: TeamPlace,
  files: TeamFiles = LIVE_TEAM_FILES,
): ReadonlyArray<TeamMember> {
  return useProjectTeamQuery(place, files).members;
}
