// oxlint-disable effecttsgo/node-builtin-import -- root-contained reads and hashes of live team files.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { BotTeamCheckFile } from "@t3tools/contracts/workflow";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  BOT_TEAM_SETTINGS_PATH,
  type BotTeamSettings,
  type BotTeamSettingsResult,
  normalizeTeamPath,
  parseBotTeamSettings,
  validateBotTeamSettings,
} from "@t3tools/shared/botTeamSettings";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isRoomDomainError, RoomDomainError } from "./workflowRoomLog.ts";
import {
  fsP,
  isSafeBotId,
  parseJsonObject,
  readFullBytesStrict,
  readFullTextStrict,
  walkPath,
} from "./workflowTeamSetupScanFs.ts";

export const sha256 = (data: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const Binding = Schema.Struct({
  environmentId: Schema.String,
  projectId: Schema.String,
  root: Schema.String,
});
const isSameBinding = Schema.toEquivalence(Binding);

const AcceptanceRecord = Schema.Struct({
  version: Schema.Literal(1),
  /** New for every write, so two equal acceptances still differ. */
  acceptanceId: Schema.String,
  binding: Binding,
  settings: Schema.Unknown,
  profiles: Schema.Record(Schema.String, Schema.String),
  checkFiles: Schema.Array(BotTeamCheckFile),
  pending: Schema.NullOr(Schema.String),
});
const RecordFile = Schema.fromJsonString(AcceptanceRecord);
const decodeRecord = Schema.decodeEffect(RecordFile);
const encodeRecord = Schema.encodeEffect(RecordFile);

export interface Acceptance {
  readonly settings: BotTeamSettings;
  /** Each accepted bot's {@link profileDigest}. */
  readonly profiles: Readonly<Record<string, string>>;
  readonly checkFiles: ReadonlyArray<BotTeamCheckFile>;
  /** Why a person must accept again, even if the files come to match this record once more. */
  readonly pending: string | null;
}

type Workspace = { readonly id: string; readonly root: string };

/** One file per environment, project and canonical folder, all outside any project. */
export const makeAcceptanceStore = Effect.gen(function* () {
  const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;

  const locate = ({ id, root }: Workspace) => {
    const binding = { environmentId, projectId: id, root: normalizeProjectPathForComparison(root) };
    const name = `${sha256(JSON.stringify(binding))}.json`;
    return { binding, file: path.join(stateDir, "bot-team-acceptance", name) };
  };

  return {
    /** `null` when nothing was accepted here, `"unreadable"` when a record exists but can't be trusted. */
    read: Effect.fn("botTeamAcceptanceStore.read")(function* (workspace: Workspace) {
      const { binding, file } = locate(workspace);
      const text = yield* fs.readFileString(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.orElseSucceed(() => ""),
      );
      if (text === null) return { digest: "none", accepted: null };
      const digest = sha256(text);
      const record = yield* decodeRecord(text).pipe(Effect.orElseSucceed(() => null));
      const settings = record && validateBotTeamSettings(record.settings);
      if (!record || !settings?.ok || !isSameBinding(record.binding, binding))
        return { digest, accepted: "unreadable" as const };
      const { profiles, checkFiles, pending } = record;
      const accepted: Acceptance = { settings: settings.value, profiles, checkFiles, pending };
      return { digest, accepted };
    }),
    write: Effect.fn("botTeamAcceptanceStore.write")(
      function* (workspace: Workspace, acceptance: Acceptance) {
        const { binding, file } = locate(workspace);
        const acceptanceId = NodeCrypto.randomUUID();
        const contents = yield* encodeRecord({ version: 1, acceptanceId, binding, ...acceptance });
        yield* writeFileStringAtomically({ filePath: file, contents });
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new RoomDomainError({
            problem:
              "This computer could not record the accepted team. Review and accept it again.",
            cause,
          }),
      ),
    ),
  };
});

/** Covers all of a profile except `paused`, which a person may switch without a new acceptance. */
export const profileDigest = (text: string) => {
  const profile = parseJsonObject(text);
  if (!profile) return sha256(`invalid\n${text}`);
  const { paused: _paused, ...rest } = profile;
  return sha256(JSON.stringify(rest));
};

const problemOf = (error: unknown) =>
  isRoomDomainError(error) ? error.problem : "could not be read.";

export interface LiveTeam {
  /** `null` when the project has no `team/settings.json`. */
  readonly settings: BotTeamSettingsResult | null;
  readonly bots: Readonly<Record<string, { readonly digest: string; readonly paused: boolean }>>;
  /** Changes with any edit to the settings text or to a profile, except pausing. */
  readonly digest: string;
}

export async function readLiveTeam(root: string): Promise<LiveTeam> {
  let settingsText: string | null = null;
  let settings: BotTeamSettingsResult | null = null;
  try {
    settingsText = await readFullTextStrict(root, BOT_TEAM_SETTINGS_PATH);
    if (settingsText !== null) settings = parseBotTeamSettings(settingsText);
  } catch (error) {
    settings = { ok: false, problem: problemOf(error) };
  }
  const bots: Record<string, { digest: string; paused: boolean }> = {};
  const team = await walkPath(root, "team", false);
  const entries = team.exists ? await fsP.readdir(team.abs, { withFileTypes: true }) : [];
  for (const { name } of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!isSafeBotId(name)) continue;
    try {
      const text = await readFullTextStrict(root, `team/${name}/profile.json`);
      if (text === null) continue;
      bots[name] = { digest: profileDigest(text), paused: parseJsonObject(text)?.paused === true };
    } catch {
      // A linked, oversized or locked profile still names a bot, and never matches an accepted one.
      bots[name] = { digest: "unreadable", paused: false };
    }
  }
  const digests = Object.entries(bots).map(([id, bot]) => [id, bot.digest]);
  const digest = sha256(JSON.stringify([settings?.ok || settings?.problem, settingsText, digests]));
  return { settings, bots, digest };
}

/** Hashes the check files, and says which team paths are missing, linked or in another project. */
export async function readTeamPaths(
  root: string,
  settings: BotTeamSettings,
  projectRoots: ReadonlyArray<string>,
) {
  const nested: string[] = [];
  for (const other of projectRoots) {
    const real = await fsP.realpath(other).catch(() => other);
    if (isSameOrInsideProjectPath(root, real) && !isSameOrInsideProjectPath(real, root))
      nested.push(real);
  }
  const inNested = (abs: string) => nested.some((other) => isSameOrInsideProjectPath(other, abs));
  // The true path, so a Windows short name can't stand in for a folder the rules exclude.
  const isOffLimits = (abs: string) =>
    normalizeTeamPath(NodePath.relative(root, abs)) === null || inNested(abs);
  const problems: string[] = [];
  const checkFiles: BotTeamCheckFile[] = [];
  const hash = async (path: string) => {
    const bytes = await readFullBytesStrict(root, path);
    if (bytes) checkFiles.push({ path, sha256: sha256(bytes) });
    else problems.push(`Check file "${path}" is missing.`);
  };
  for (const [label, paths, read] of [
    ["Check file", settings.check.files, hash],
    ["Copy root", settings.check.roots ?? [], null],
  ] as const) {
    for (const path of paths) {
      try {
        const found = await walkPath(root, path, false);
        if (!found.exists) problems.push(`${label} "${path}" is missing.`);
        else if (isOffLimits(found.abs))
          problems.push(`${label} "${path}" belongs to another project or a protected folder.`);
        else await read?.(path);
      } catch (error) {
        problems.push(`${label} "${path}": ${problemOf(error)}`);
      }
    }
  }
  for (const { id, writeRoots } of settings.makers) {
    for (const path of writeRoots) {
      const label = `Maker "${id}" write folder "${path}"`;
      try {
        // It may not exist yet. What does exist on the way there must be the project's own folders.
        const found = await walkPath(root, path, false);
        if (found.exists && !found.stat.isDirectory()) problems.push(`${label} is not a folder.`);
        else if (isOffLimits(found.abs))
          problems.push(`${label} belongs to another project or a protected folder.`);
      } catch (error) {
        problems.push(`${label}: ${problemOf(error)}`);
      }
    }
  }
  return { checkFiles, problems };
}
