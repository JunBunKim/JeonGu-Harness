import { STRIPPED_INHERITED_PROVIDER_ENV_KEYS } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import type * as ServerConfig from "../config.ts";
import { sealEnvironment } from "../os-jank.ts";
import { auditUntrustedRepo } from "./untrustedGitConfig.ts";
import { validateUntrustedRepoPath } from "./untrustedPath.ts";

const CREDENTIAL_NAMES: ReadonlySet<string> = new Set(STRIPPED_INHERITED_PROVIDER_ENV_KEYS);

/** Whether an untrusted session must never hold this variable, however it is spelled. */
export const isUntrustedCredentialName = (name: string) => CREDENTIAL_NAMES.has(name.toUpperCase());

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
  const found = Object.keys(yield* HostProcess.Environment).filter(isUntrustedCredentialName);
  if (found.length === 0) return;
  return yield* new UntrustedModeError({
    detail: `unset ${found.join(", ")} first; everything this server starts would inherit it.`,
  });
});

const FORCED_ENVIRONMENT = {
  T3CODE_LAN: "false",
  T3CODE_TAILSCALE_SERVE: "false",
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
};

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

  // Saved projects would open unaudited, and turning Connect off would unlink an everyday home.
  const requested = yield* validateUntrustedRepoPath(rawRepoPath);
  const claimed = yield* fs.readFileString(claimPath).pipe(Effect.option);
  const reusable = Option.isSome(claimed)
    ? claimed.value === requested
    : !(yield* fs.exists(config.dbPath));
  if (!reusable) {
    return yield* new UntrustedModeError({
      detail: `${config.baseDir} already holds other JeonGu data. Use --base-dir with a folder kept for this repository.`,
    });
  }

  const {
    repoRoot,
    path: scrubbedPath,
    gitEnv,
  } = yield* auditUntrustedRepo({
    rawRepoPath: requested,
    rawPath: environment.PATH ?? environment.Path ?? environment.path ?? "",
    isolationDir,
  });
  yield* fs.writeFileString(claimPath, repoRoot);

  const platform = yield* HostProcess.Platform;
  yield* Effect.sync(() => {
    for (const name of Object.keys(environment)) {
      if (/^GIT_/iu.test(name)) delete environment[name];
    }
    applyShellEnvironment(environment, { PATH: scrubbedPath }, platform);
    Object.assign(environment, gitEnv, FORCED_ENVIRONMENT);
    sealEnvironment(environment);
  });
  return { ...config, untrustedRepoPath: repoRoot };
});
