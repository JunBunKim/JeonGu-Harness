import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import type * as ServerConfig from "../config.ts";
import { auditUntrustedRepo } from "./untrustedGitConfig.ts";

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

  // Saved projects would open unaudited, `t3 project` can add some while the server is stopped, and
  // turning Connect off would unlink an everyday home. So no session reuses a data folder.
  if ((yield* fs.exists(config.dbPath)) || (yield* fs.exists(claimPath))) {
    return yield* new UntrustedModeError({
      detail: `${config.baseDir} was used before. Pass --base-dir with a new folder.`,
    });
  }

  const {
    repoRoot,
    path: scrubbedPath,
    gitEnv,
  } = yield* auditUntrustedRepo({
    rawRepoPath,
    rawPath: environment.PATH ?? environment.Path ?? environment.path ?? "",
    isolationDir,
  });
  // Exclusive, so of two servers starting at once only one gets the folder.
  yield* fs.writeFileString(claimPath, repoRoot, { flag: "wx" });

  const platform = yield* HostProcess.Platform;
  yield* Effect.sync(() => {
    for (const name of Object.keys(environment)) {
      if (/^GIT_/iu.test(name)) delete environment[name];
    }
    applyShellEnvironment(environment, { PATH: scrubbedPath }, platform);
    Object.assign(environment, gitEnv, HostProcess.UNTRUSTED_FORCED_ENVIRONMENT);
    HostProcess.sealEnvironment(environment);
  });
  return { ...config, untrustedRepoPath: repoRoot };
});
