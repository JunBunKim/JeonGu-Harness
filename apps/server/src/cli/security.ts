import { JEONGU_BRAND } from "@t3tools/shared/jeonguBrand";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  qualifyBuild,
  resolveCurrentQualificationTarget,
  runWorktreeQualificationFixture,
} from "../security/qualify.ts";
import { layerSystemTaskkill } from "../security/systemTaskkill.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { baseDirFlag } from "./serverFlags.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const userError = (error: Error) =>
  new CliError.UserError({ cause: error, userMessage: error.message });

/** This home's paths and policy, read without creating anything in it, and how checks start programs. */
const everydayServerLayer = (baseDir: Option.Option<string>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig({ baseDir }, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      return Layer.mergeAll(
        ServerConfig.layer(config),
        ManagedPolicy.layerInstalled,
        ProcessRunner.layer,
      );
    }),
  ).pipe(Layer.provideMerge(layerSystemTaskkill()));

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
        Effect.mapError(userError),
      );
      yield* Console.log(
        status === "qualified"
          ? `JeonGu ${receipt.serverVersion} is qualified: it left submodules out of every worktree it was told to.`
          : `JeonGu ${receipt.serverVersion} is already qualified. Use --retest to test it again.`,
      );
    }),
  ),
);

const preflightCommand = Command.make("preflight", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the result as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Check that the server you use every day is the qualified build, answers only this computer, and holds no Git credentials. Does not check any repository.",
  ),
  Command.withHandler(
    Effect.fn("cli.security.preflight")(function* ({ baseDir, json }) {
      const { runSecurityPreflight } = yield* Effect.promise(
        () => import("../security/preflight.ts"),
      );
      const result = yield* runSecurityPreflight().pipe(
        Effect.provide(everydayServerLayer(baseDir)),
        // Logs go to stdout too, where they would corrupt the JSON.
        Effect.provideService(References.MinimumLogLevel, "Error"),
        Effect.tapError((error) =>
          json ? Console.log(encodeJson({ passed: false, error: error.message })) : Effect.void,
        ),
        Effect.mapError(userError),
      );
      yield* Console.log(
        json
          ? encodeJson({ passed: true, checked: "everyday server", ...result })
          : [
              `Passed: JeonGu ${result.serverVersion} (process ${result.pid}, port ${result.port}) is the qualified build, leaves submodules out, answers only this computer, and none of its ${result.processCount} processes holds a Git credential.`,
              `This checked the everyday server only, not any repository's Git settings or nested repositories. To open a repository you do not trust, use \`${JEONGU_BRAND.cliName} security open <path>\`.`,
            ].join("\n"),
      );
    }),
  ),
);

const openCommand = Command.make("open", {
  path: Argument.String("path").pipe(Argument.withDescription("The repository to open.")),
  baseDir: baseDirFlag,
  noOpen: Flag.Boolean("no-open").pipe(
    Flag.withDescription("Print the pairing URL without opening a browser."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Check a repository you do not trust, then open it alone in a temporary server that only this computer can reach. Runs until you press Ctrl+C.",
  ),
  Command.withHandler(
    Effect.fn("cli.security.open")(function* ({ path, baseDir, noOpen }) {
      const [{ openUntrustedRepo }, ExternalLauncher] = yield* Effect.promise(() =>
        Promise.all([
          import("../security/openUntrusted.ts"),
          import("../process/externalLauncher.ts"),
        ]),
      );
      return yield* openUntrustedRepo({ rawRepoPath: path, openBrowser: !noOpen }).pipe(
        Effect.provide(
          ExternalLauncher.layer.pipe(Layer.provideMerge(everydayServerLayer(baseDir))),
        ),
        Effect.provideService(References.MinimumLogLevel, "Warn"),
        Effect.mapError(userError),
      );
    }),
  ),
);

export const securityCommand = Command.make("security").pipe(
  Command.withDescription("Run the checks for using JeonGu with untrusted repositories."),
  Command.withSubcommands([qualifyCommand, preflightCommand, openCommand]),
);
