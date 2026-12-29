import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import {
  qualifyBuild,
  resolveCurrentQualificationTarget,
  runWorktreeQualificationFixture,
} from "../security/qualify.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { baseDirFlag } from "./serverFlags.ts";

const qualifyCommand = Command.make("qualify", {
  baseDir: baseDirFlag,
  retest: Flag.Boolean("retest").pipe(
    Flag.withDescription("Test again, even if this build passed or recently failed."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Test that this build leaves Git submodules out of new worktrees when told to, and record the result.",
  ),
  Command.withHandler(
    Effect.fn("cli.security.qualify")(function* ({ baseDir, retest }) {
      const config = yield* resolveCliAuthConfig({ baseDir }, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
      const { status, receipt } = yield* resolveCurrentQualificationTarget().pipe(
        Effect.flatMap((target) =>
          qualifyBuild({
            target,
            stateDir: config.stateDir,
            retest,
            ...(Option.isSome(running) && {
              activeManagedPolicyFingerprint: running.value.managedPolicy?.fingerprint ?? null,
            }),
            runFixture: () =>
              Console.log(
                "Testing this build in a temporary home. This takes about a minute.",
              ).pipe(Effect.andThen(runWorktreeQualificationFixture(target))),
          }),
        ),
        Effect.mapError(
          (error) => new CliError.UserError({ cause: error, userMessage: error.message }),
        ),
      );
      yield* Console.log(
        status === "qualified"
          ? `JeonGu ${receipt.serverVersion} is qualified: it left submodules out of every worktree it was told to.`
          : `JeonGu ${receipt.serverVersion} is already qualified. Use --retest to test it again.`,
      );
    }),
  ),
);

export const securityCommand = Command.make("security").pipe(
  Command.withDescription("Run the checks for using JeonGu with untrusted repositories."),
  Command.withSubcommands([qualifyCommand]),
);
