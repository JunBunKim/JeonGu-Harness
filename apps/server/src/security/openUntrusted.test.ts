import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import {
  makeStandInServer,
  passedReceipt,
  type StandInBehavior,
} from "../testUtils/standInServer.ts";
import { openUntrustedRepo } from "./openUntrusted.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  Layer.fresh(TestConsole.layer),
);

const SECRET = "stand-in-secret";

/** Node stands in for a qualified `t3`: each server it is asked to start runs the stand-in. */
const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const program = yield* HostProcess.ExecutablePath;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-" }));
  const repo = path.join(root, "repo");
  yield* fs.makeDirectory(path.join(repo, "nested"), { recursive: true });
  yield* spawner.string(ChildProcess.make("git", ["init", "-q", repo]));
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(root, path.join(root, "everyday"))),
  );
  const receiptPath = path.join(config.stateDir, "security-qualification.json");
  const receipt = yield* passedReceipt(program);
  yield* fs.writeFileString(receiptPath, JSON.stringify(receipt));
  const standIn = yield* makeStandInServer;
  const servers: Array<{ pid: number; env: Record<string, unknown>; home: string }> = [];

  const open = (
    behavior: StandInBehavior = {},
    { launchBrowser = (_url: string): Effect.Effect<void> => Effect.void, standalone = true } = {},
  ) =>
    openUntrustedRepo({ rawRepoPath: repo, openBrowser: true }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || command.args[0] !== "serve") {
            return spawner.spawn(command);
          }
          const { env = {}, cwd = "" } = command.options;
          return spawner
            .spawn(
              ChildProcess.make(
                command.command,
                [...standIn.args(behavior), ...command.args],
                command.options,
              ),
            )
            .pipe(
              Effect.tap(({ pid }) =>
                Effect.sync(() => servers.push({ pid, env, home: path.dirname(cwd) })),
              ),
            );
        }),
      ),
      Effect.provideService(HostProcess.IsExecutable, standalone),
      Effect.provideService(HostProcess.Environment, {
        ...hostEnv,
        SSH_AUTH_SOCK: SECRET,
        GITHUB_TOKEN: SECRET,
        GH_TOKEN: SECRET,
        GIT_SSH_COMMAND: SECRET,
        OPENAI_API_KEY: SECRET,
      }),
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provide(
        Layer.merge(
          ManagedPolicy.layerTest(),
          Layer.effect(
            ExternalLauncher.ExternalLauncher,
            Effect.map(ExternalLauncher.make, (launcher) => ({ ...launcher, launchBrowser })),
          ),
        ),
      ),
    );
  /** Why `open` refused, having shown no link and left no server or home behind. */
  const refusal = Effect.fnUntraced(function* (behavior?: StandInBehavior) {
    const { message } = yield* Effect.flip(open(behavior));
    assert.isNull(yield* standIn.registered, message);
    assert.notInclude((yield* TestConsole.logLines).join("\n"), "token=", message);
    for (const { pid, home } of servers) {
      assert.isFalse(isProcessAlive(pid), message);
      assert.isFalse(yield* fs.exists(home), message);
    }
    return message;
  });
  return { fs, path, repo, config, receipt, receiptPath, standIn, servers, open, refusal };
});

it.live("opens one repository in a clean server, then removes it all when stopped", () =>
  Effect.gen(function* () {
    const { fs, repo, standIn, servers, open } = yield* makeFixture;
    const opened = yield* Deferred.make<string>();
    const running = yield* open(
      {},
      { launchBrowser: (url) => Effect.asVoid(Deferred.succeed(opened, url)) },
    ).pipe(Effect.forkScoped);
    const browserUrl = yield* Effect.raceFirst(
      Deferred.await(opened),
      Fiber.join(running).pipe(Effect.as("stopped early")),
    );
    const [server] = servers;
    assert.match(browserUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.include((yield* TestConsole.logLines).join("\n"), `${browserUrl}/pair#token=`);
    assert.strictEqual((yield* standIn.registered)?.workspaceRoot, repo);
    assert.notInclude(JSON.stringify(server?.env), SECRET);
    assert.isTrue(isProcessAlive(server!.pid));

    yield* Fiber.interrupt(running);
    assert.isFalse(isProcessAlive(server!.pid));
    assert.isFalse(yield* fs.exists(server!.home));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("stops a server that fails its checks before it gets the repository or a link", () =>
  Effect.gen(function* () {
    const { servers, refusal } = yield* makeFixture;
    const cases: ReadonlyArray<readonly [StandInBehavior, string]> = [
      [{ exitCode: 78 }, "exit code 78"],
      [{ record: { untrustedMode: false } }, "did not start as the untrusted session"],
      [{ record: { pid: process.pid } }, "did not start as the untrusted session"],
      [{ record: { boundHost: "0.0.0.0" } }, "it listens on 0.0.0.0"],
      [{ record: { tailscaleServeEnabled: true } }, "Tailscale Serve is on"],
      [{ record: { serverVersion: "0.0.1" } }, "server version"],
      [{ listens: false }, "has no TCP listener"],
      [{ leaksCredential: true }, "forbidden environment variable"],
    ];
    for (const [behavior, reason] of cases) {
      assert.include(yield* refusal(behavior), reason, JSON.stringify(behavior));
    }
    assert.lengthOf(servers, cases.length);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("starts nothing for a repository or a build that does not pass", () =>
  Effect.gen(function* () {
    const { fs, path, repo, config, receipt, receiptPath, servers, open, refusal } =
      yield* makeFixture;
    for (const [change, reason] of [
      [{ worktreeSkipVerified: false }, "No passed build qualification"],
      [{ artifactPath: path.join(repo, "t3") }, "The qualified build is"],
      [{ artifactSha256: "tampered" }, "qualification: artifact."],
      [{ serverVersion: "0.0.1" }, "server version"],
      [{ managedPolicyFingerprint: "older" }, "managed policy"],
    ] as const) {
      yield* fs.writeFileString(receiptPath, JSON.stringify({ ...receipt, ...change }));
      assert.include(yield* refusal(), reason);
    }
    yield* fs.writeFileString(receiptPath, JSON.stringify(receipt));
    const unbundled = yield* Effect.flip(open({}, { standalone: false }));
    assert.include(unbundled.message, "Only a packaged JeonGu");

    yield* fs.makeDirectory(path.join(repo, "nested", ".git"));
    assert.include(yield* refusal(), "nested repository");
    assert.isEmpty(servers);
    assert.isFalse(yield* fs.exists(config.dbPath));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
