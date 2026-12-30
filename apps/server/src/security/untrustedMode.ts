import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  applyShellEnvironment,
  resolveSpawnCommand,
  SpawnExecutableResolution,
} from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { auditUntrustedRepo } from "./untrustedGitConfig.ts";
import {
  inspectPlannedFolder,
  mayBeOnPath,
  resolveSafeGitExecutable,
  type UntrustedRepoPath,
  validateUntrustedRepoPath,
} from "./untrustedPath.ts";

const CREDENTIAL_NAMES: ReadonlySet<string> = new Set(HostProcess.GIT_CREDENTIAL_ENV_NAMES);

export class UntrustedModeError extends Schema.TaggedError<UntrustedModeError>()(
  "UntrustedModeError",
  { detail: Schema.String },
) {
  // EX_CONFIG: a supervisor must not restart into the same refusal.
  override readonly [Runtime.errorExitCode] = 78;
  override get message(): string {
    return `Untrusted mode did not start: ${this.detail}`;
  }
}

/** Runs before anything else in the launch, so a credential is never merely hidden later. */
export const assertNoAmbientCredentials = Effect.gen(function* () {
  const found = Object.keys(yield* HostProcess.Environment).filter((name) =>
    CREDENTIAL_NAMES.has(name.toUpperCase()),
  );
  if (found.length === 0) return;
  return yield* new UntrustedModeError({
    detail: `unset ${found.join(", ")} first; everything this server starts would inherit it.`,
  });
});

/**
 * Refuses a data folder anything has used. Saved projects and worktrees would open unaudited,
 * `t3 project` can add some while the server is stopped, an older `state.sqlite` is imported on
 * start, and turning Connect off would unlink an everyday home. Only reads: preparing the folders
 * deletes old uploads, which through a link would be someone else's.
 */
const requireFreshState = Effect.fnUntraced(function* (
  config: ServerConfig.ServerConfig["Service"],
  isolationDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Everything `ensureServerDirectories` and the audit create or write in.
  for (const folder of [
    config.baseDir,
    config.stateDir,
    isolationDir,
    config.worktreesDir,
    config.attachmentsDir,
    config.logsDir,
    config.providerLogsDir,
    config.terminalLogsDir,
    config.providerStatusCacheDir,
    ...[
      config.keybindingsConfigPath,
      config.settingsPath,
      config.anonymousIdPath,
      config.serverRuntimeStatePath,
    ].map((file) => path.dirname(file)),
  ]) {
    yield* inspectPlannedFolder(folder);
  }
  const entries = (folder: string) =>
    fs.readDirectory(folder).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
  const state = yield* entries(path.dirname(config.dbPath));
  const used =
    state.some((name) => /^(?:state(?:v2)?\.sqlite|\.v2-import-)/iu.test(name)) ||
    (yield* entries(isolationDir)).length > 0 ||
    (yield* entries(config.worktreesDir)).length > 0;
  if (!used) return;
  return yield* new UntrustedModeError({
    detail: `${config.baseDir} was used before. Pass --base-dir with a new folder.`,
  });
});

const withPath = (environment: NodeJS.ProcessEnv, path: string, platform: NodeJS.Platform) => {
  const copy = { ...environment };
  applyShellEnvironment(copy, { PATH: path }, platform);
  return copy;
};

/** The file the server's own Git commands start under `env`, or null when it is not one program. */
const spawnedGit = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const resolved = yield* resolveSpawnCommand("git", [], { env });
  if (resolved.shell) return null;
  // Off Windows a bare name is left for the spawn itself to find on PATH.
  const command =
    resolved.command === "git"
      ? yield* Effect.promise(async () => resolveExecutable("git", platform, env))
      : resolved.command;
  if (command === undefined) return null;
  return yield* fs.realPath(command).pipe(Effect.orElseSucceed(() => null));
});

/** The wrapper's folder leads PATH, so it obeys the rule every other folder there does. */
const requireSafeWrapperFolder = Effect.fnUntraced(function* (
  folder: string,
  repoRoot: UntrustedRepoPath,
) {
  if (yield* mayBeOnPath(folder, repoRoot)) return;
  return yield* new UntrustedModeError({
    detail: `${folder} is inside the repository or cannot be on PATH. Pass --base-dir with a folder elsewhere.`,
  });
});

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Off Windows, Git shares `/usr/bin` with the system's other tools. A folder holding only this
 * script goes before it on PATH, so the tools stay and `git` still means the audited file.
 */
export const writeGitWrapper = Effect.fnUntraced(function* (
  isolationDir: string,
  realGit: string,
  repoRoot: UntrustedRepoPath,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (/[\0\r\n]/u.test(realGit)) {
    return yield* new UntrustedModeError({
      detail: "the path of the checked Git contains control characters.",
    });
  }
  const folder = path.join(isolationDir, "bin");
  return yield* Effect.gen(function* () {
    yield* requireSafeWrapperFolder(yield* inspectPlannedFolder(folder), repoRoot);
    yield* fs.makeDirectory(folder);
    // Again, now that it exists: a folder above it can have become a link in between.
    const canonical = yield* validateUntrustedRepoPath(folder);
    yield* requireSafeWrapperFolder(canonical, repoRoot);
    const wrapper = path.join(canonical, "git");
    const script = `#!/bin/sh\nexec ${quoteShell(realGit)} "$@"\n`;
    yield* fs.writeFileString(wrapper, script, { flag: "wx", mode: 0o755 });
    // The umask can take the execute bits from the mode above.
    yield* fs.chmod(wrapper, 0o755);
    return wrapper;
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "UntrustedModeError"
        ? cause
        : new UntrustedModeError({
            detail: `no Git wrapper could be made in ${folder}: ${cause.message}`,
          }),
    ),
  );
});

/** Started by its path: past a `git` that a noexec mount refuses, a PATH lookup finds the next. */
export const probeGitWrapper = Effect.fnUntraced(function* (
  isolationDir: string,
  wrapper: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(wrapper, ["--version"], {
        cwd: isolationDir,
        env,
        extendEnv: false,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        ({ message }) =>
          new UntrustedModeError({ detail: `${wrapper} could not be started: ${message}` }),
      ),
    );
  if (exitCode === 0) return;
  return yield* new UntrustedModeError({ detail: `${wrapper} exited with ${exitCode}.` });
});

/**
 * Puts the given Git first and drops every folder that holds another one: were that file removed,
 * commands must fail instead of running an unchecked Git. Only a literal `/usr/bin` stays off
 * Windows, because the system's own tools live there.
 */
export const pathForAuditedGit = Effect.fnUntraced(function* (
  scrubbedPath: string,
  gitExecutable: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = yield* HostProcess.isWindows;
  const delimiter = windows ? ";" : ":";
  const names = windows ? ["git", "git.exe", "git.cmd", "git.bat", "git.com"] : ["git"];
  const gitFolder = path.dirname(gitExecutable);
  const others = yield* Effect.filter(
    scrubbedPath.split(delimiter).filter((folder) => folder !== "" && folder !== gitFolder),
    (folder) =>
      Effect.forEach(names, (name) => fs.exists(path.join(folder, name))).pipe(
        Effect.map((found) => !found.includes(true) || (!windows && folder === "/usr/bin")),
        Effect.orElseSucceed(() => false),
      ),
    { concurrency: 8 },
  );
  return [gitFolder, ...others].join(delimiter);
});

/**
 * Audits the repository, then hardens this process's own environment, which every Git command,
 * agent and terminal inherits. Runs before the database opens or the server binds.
 */
export const enterUntrustedMode = Effect.fn("untrustedMode.enter")(function* (
  config: ServerConfig.ServerConfig["Service"],
  rawRepoPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const isolationDir = path.join(config.stateDir, "untrusted");
  const claimPath = path.join(isolationDir, "repository");

  const platform = yield* HostProcess.Platform;
  yield* requireFreshState(config, isolationDir).pipe(
    Effect.mapError((cause) =>
      platform !== "win32" &&
      cause._tag === "UntrustedPathError" &&
      cause.reason === "alternate-data-stream"
        ? new UntrustedModeError({
            detail: `${cause.path} contains a colon, which separates folders on PATH. Pass --base-dir with a folder elsewhere.`,
          })
        : cause,
    ),
  );
  if (platform !== "win32") {
    // Before anything is created: a refused data folder can be inside the repository.
    yield* requireSafeWrapperFolder(
      yield* inspectPlannedFolder(path.join(isolationDir, "bin")),
      yield* validateUntrustedRepoPath(rawRepoPath),
    );
  }
  yield* ServerConfig.ensureServerDirectories(config);
  yield* fs.makeDirectory(config.cwd, { recursive: true });
  yield* fs.makeDirectory(path.dirname(config.serverTracePath), { recursive: true });
  // Again, now that both exist: Git would follow a link and put worktrees outside this folder.
  yield* validateUntrustedRepoPath(config.stateDir);
  yield* validateUntrustedRepoPath(config.worktreesDir);

  const rawPath = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  const prepend = (file: string) => [path.dirname(file), rawPath].join(delimiter);
  // Git for Windows' launcher and Apple's shim stand for another program, which is the one the
  // server starts. Audit that one.
  const found = yield* resolveSafeGitExecutable(
    rawPath,
    yield* validateUntrustedRepoPath(rawRepoPath),
  );
  const launched = yield* spawnedGit(withPath(environment, prepend(found), platform));
  const {
    repoRoot,
    path: scrubbedPath,
    gitEnv,
    gitExecutable,
  } = yield* auditUntrustedRepo({ rawRepoPath, rawPath: prepend(launched ?? found), isolationDir });
  const launcher =
    platform === "win32"
      ? gitExecutable
      : yield* writeGitWrapper(isolationDir, yield* fs.realPath(gitExecutable), repoRoot);
  const hardenedPath = yield* pathForAuditedGit(scrubbedPath, launcher);
  const actual = yield* spawnedGit(withPath(environment, hardenedPath, platform));
  if (actual === null || actual !== (yield* fs.realPath(launcher))) {
    return yield* new UntrustedModeError({
      detail: `Git commands would run ${actual ?? "a script or nothing"} instead of the checked ${launcher}.`,
    });
  }
  const harden = (target: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(target)) {
      // Off Windows, Git starts through /bin/sh, which can run the file that ENV or BASH_ENV names.
      if (/^GIT_/iu.test(name) || (platform !== "win32" && /^(?:BASH_)?ENV$/iu.test(name))) {
        delete target[name];
      }
    }
    applyShellEnvironment(target, { PATH: hardenedPath }, platform);
    return Object.assign(target, gitEnv, HostProcess.UNTRUSTED_FORCED_ENVIRONMENT);
  };
  if (platform !== "win32") {
    yield* probeGitWrapper(isolationDir, launcher, harden({ ...environment }));
  }
  // Exclusive, so of two servers starting at once only one gets the folder.
  yield* fs.writeFileString(claimPath, repoRoot, { flag: "wx" });

  yield* Effect.sync(() => {
    harden(environment);
    HostProcess.sealEnvironment(environment);
  });
  return { ...config, untrustedRepoPath: repoRoot };
});
