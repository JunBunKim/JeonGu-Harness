import * as NodeOS from "node:os";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { serverClient } from "../cli/runningServer.ts";
import * as ServerConfig from "../config.ts";
import { UNTRUSTED_STDIN_MARKER } from "../launcherWatch.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { requireQualifiedArtifact, SecurityCheckError, verifyRunningServer } from "./preflight.ts";
import {
  awaitServerRuntimeState,
  hostRuntimeEnvironment,
  makeIsolatedRunDir,
  prepareIsolatedHome,
  readQualificationReceipt,
  resolveCurrentQualificationTarget,
  resolveTarget,
  verifyQualificationReceipt,
} from "./qualify.ts";
import { auditUntrustedRepo } from "./untrustedGitConfig.ts";
import { isInside, validateUntrustedRepoPath } from "./untrustedPath.ts";

/** What a browser needs to find the user's session and profile. Leaves out what names programs to run. */
const DESKTOP_ENV_KEYS =
  "HOME USER LOGNAME LANG TMPDIR USERPROFILE APPDATA LOCALAPPDATA TEMP TMP DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP XDG_SESSION_TYPE WSL_DISTRO_NAME WSL_INTEROP".split(
    " ",
  );

/** Signs in to the server through its own data folder and adds the one repository it accepts. */
const registerRepository = Effect.fn("openUntrusted.registerRepository")(
  function* (config: ServerConfig.ServerConfig["Service"], origin: string, repoRoot: string) {
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    return yield* Effect.gen(function* () {
      const client = yield* serverClient(origin, AuthStandardClientScopes);
      yield* client.projects.mutate({
        headers: {},
        payload: {
          type: "project.create",
          commandId: CommandId.make(yield* random.uuidV4()),
          projectId: ProjectId.make(yield* random.uuidV4()),
          title: path.basename(repoRoot).trim() || "project",
          workspaceRoot: repoRoot,
        },
      });
      return yield* (yield* EnvironmentAuth.EnvironmentAuth).issueStartupPairingUrl(origin);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
        ),
      ),
    );
  },
  Effect.mapError(
    () =>
      // oxlint-disable-next-line t3code/require-error-cause -- Request failures can hold the session token.
      new SecurityCheckError({
        detail: "The isolated server passed its checks but did not add the repository.",
      }),
  ),
);

/**
 * Whether SIGTERM has arrived. The runtime interrupts for it as it does for Ctrl+C, so this listens
 * first: by the time anything is interrupted, the two can be told apart.
 */
const watchTermination = Effect.acquireRelease(
  Effect.sync(() => {
    const signal = { received: false };
    const onTerminate = () => {
      signal.received = true;
    };
    process.prependListener("SIGTERM", onTerminate);
    return { signal, onTerminate };
  }),
  ({ onTerminate }) => Effect.sync(() => process.removeListener("SIGTERM", onTerminate)),
).pipe(Effect.map(({ signal }) => signal));

/**
 * Opens one repository in a server of its own, and returns once that server stops. The repository is
 * added and the link printed only after it, this build and the running server pass every check.
 * Interrupting this removes the session. One that ends any other way once opened, by SIGTERM or a
 * clean stop of the server included, may hold unsaved work and is kept.
 */
export const openUntrustedRepo = Effect.fn("openUntrusted.open")(function* (input: {
  readonly rawRepoPath: string;
  readonly openBrowser: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const everyday = yield* ServerConfig.ServerConfig;
  const hostEnv = yield* HostProcess.Environment;

  const repoRoot = yield* validateUntrustedRepoPath(input.rawRepoPath);
  // Resolved first: macOS keeps its temporary folder behind a link, which the check would refuse.
  const tempRoot = yield* validateUntrustedRepoPath(yield* fs.realPath(NodeOS.tmpdir()));
  if (yield* isInside(repoRoot, tempRoot)) {
    return yield* new SecurityCheckError({
      detail: `The temporary folder ${tempRoot} is inside the repository, where the session's sign-ins would be kept. Point TEMP, TMP or TMPDIR somewhere else.`,
    });
  }

  const termination = yield* watchTermination;
  let opened = false;
  let launcherStopping = false;
  const runDir = yield* makeIsolatedRunDir(
    { prefix: "t3-untrusted-", directory: tempRoot },
    () => opened && !launcherStopping,
  );
  const audit = yield* auditUntrustedRepo({
    rawRepoPath: repoRoot,
    rawPath: hostEnv.PATH ?? hostEnv.Path ?? hostEnv.path ?? "",
    isolationDir: path.join(runDir, "audit"),
  });

  const target = yield* resolveCurrentQualificationTarget();
  const build = yield* resolveTarget(target);
  const receipt = yield* readQualificationReceipt(everyday.stateDir);
  yield* requireQualifiedArtifact(build, receipt);
  const policy = yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy);
  yield* verifyQualificationReceipt({
    receipt,
    artifactPath: build.artifactPath,
    runtime: {
      serverVersion: packageJson.version,
      managedPolicyFingerprint: policy?.fingerprint ?? null,
    },
  });

  const { home, baseDir, env } = yield* prepareIsolatedHome(runDir);
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const port = yield* net.reserveLoopbackPort("127.0.0.1");
  yield* Console.log("The repository passed its checks. Starting an isolated server for it.");
  const server = yield* spawner.spawn(
    ChildProcess.make(
      build.executablePath,
      [
        ...build.entryArgs,
        "serve",
        "--no-browser",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        baseDir,
        "--untrusted",
        audit.repoRoot,
      ],
      {
        cwd: home,
        env: {
          ...env,
          ...(target.kind === "packaged-asar" ? { ELECTRON_RUN_AS_NODE: "1" } : undefined),
          ...(build.appImagePath === undefined ? undefined : { APPIMAGE: build.appImagePath }),
          ...audit.gitEnv,
          ...HostProcess.UNTRUSTED_FORCED_ENVIRONMENT,
          PATH: audit.path,
          [UNTRUSTED_STDIN_MARKER]: "1",
        },
        // Never written to. Its end stops the server, and comes however this process ends.
        stdin: "pipe",
        // `serve` prints a sign-in link of its own, before the checks below.
        stdout: "ignore",
        stderr: "ignore",
        forceKillAfter: "10 seconds",
      },
    ),
  );
  // Runs before the spawner stops the server by force, which on Windows is all it can do.
  yield* Effect.addFinalizer(() =>
    Stream.empty.pipe(
      Stream.run(server.stdin),
      Effect.andThen(server.exitCode),
      Effect.interruptible,
      Effect.timeout("10 seconds"),
      Effect.ignore,
    ),
  );
  const runtime = yield* awaitServerRuntimeState(server, paths.serverRuntimeStatePath).pipe(
    Effect.mapError(
      (cause) =>
        new SecurityCheckError({
          detail:
            "exitCode" in cause
              ? `The isolated server stopped while starting (exit code ${cause.exitCode}).`
              : "The isolated server did not start in time.",
        }),
    ),
  );
  if (runtime.pid !== server.pid || runtime.port !== port || runtime.untrustedMode !== true) {
    return yield* new SecurityCheckError({
      detail: "The isolated server did not start as the untrusted session it was asked for.",
    });
  }
  // Read again: `t3 security qualify --retest` may have withdrawn the receipt since.
  const { serverVersion } = yield* readQualificationReceipt(everyday.stateDir).pipe(
    Effect.flatMap((current) =>
      verifyRunningServer(runtime, current, { cwd: home, env: { ...env, PATH: audit.path } }),
    ),
    // A new server runs short commands to find its agents, which can outlast the scan's passes.
    Effect.retry({
      while: (error) => error._tag === "ProcessInspectionError" && error.reason === "tree-changing",
      schedule: Schedule.spaced("1 second"),
      times: 10,
    }),
  );

  const origin = `http://127.0.0.1:${port}`;
  const { devAuthToken: _, ...shared } = everyday;
  const config = { ...shared, ...paths, baseDir, devUrl: undefined, host: "127.0.0.1", port };
  const pairingUrl = yield* waitForHttpReady({
    baseUrl: origin,
    path: "/.well-known/t3/environment",
    makeError: () =>
      new SecurityCheckError({
        detail: "The isolated server passed its checks but did not answer.",
      }),
  }).pipe(
    Effect.andThen(registerRepository(config, origin, audit.repoRoot)),
    // Has agents of its own. Fetch can follow HTTP_PROXY, which would hand the session token to it.
    Effect.provide(NodeHttpClient.layerNodeHttp),
  );
  const kept = `Its threads and worktrees are kept in ${runDir}. Copy out what you need, then delete that folder: it also holds the sign-ins.`;
  return yield* Effect.gen(function* () {
    opened = true;
    yield* Console.log(
      [
        `Opened ${audit.repoRoot} in an isolated JeonGu ${serverVersion}. Only this computer can reach it.`,
        `  Pairing URL, for one use: ${pairingUrl}`,
        "Its home is new and empty, so sign in to your agents there.",
        "Press Ctrl+C to stop it. That deletes its threads, sign-ins and worktrees, so commit what you want to keep.",
      ].join("\n"),
    );
    if (input.openBrowser) {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      // Without the token: other accounts on this computer can read a browser's command line.
      yield* launcher
        .launchBrowser(origin, {
          // Not the temporary home, which a browser started there would keep from being removed.
          cwd: path.parse(runDir).root,
          env: {
            ...(yield* hostRuntimeEnvironment),
            ...Object.fromEntries(DESKTOP_ENV_KEYS.map((key) => [key, hostEnv[key]])),
            PATH: audit.path,
          },
        })
        .pipe(Effect.ignore);
    }
    // A server that a signal killed has no exit code, and one that was asked to stop exits with 0.
    const exitCode = yield* server.exitCode.pipe(Effect.orElseSucceed(() => "none"));
    return yield* new SecurityCheckError({
      detail: `The isolated server stopped by itself (exit code ${exitCode}). ${kept}`,
    });
  }).pipe(
    Effect.onInterrupt(() =>
      termination.received
        ? Console.log(`Another program ended this session. ${kept}`)
        : Effect.sync(() => {
            launcherStopping = true;
          }),
    ),
  );
}, Effect.scoped);
