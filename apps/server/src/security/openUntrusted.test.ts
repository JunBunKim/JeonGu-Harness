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
import * as HttpClient from "effect/http/HttpClient";
import * as Stream from "effect/Stream";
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
  tailscaleServes,
  withTailscale,
  type StandInBehavior,
  type TailscaleAnswer,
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

interface OpenOptions {
  readonly launchBrowser?: (url: string) => Effect.Effect<void>;
  readonly standalone?: boolean;
  readonly tailscale?: (port: number) => TailscaleAnswer;
  /** Runs once the server's process exists. */
  readonly onStart?: (server: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<void>;
}

/** Node stands in for a qualified `t3`: each server it is asked to start runs the stand-in. */
const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const program = yield* HostProcess.ExecutablePath;
  const windows = yield* HostProcess.isWindows;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-" }));
  const repo = path.join(root, "repo");
  const probes: Array<ChildProcess.StandardCommand> = [];
  yield* fs.makeDirectory(path.join(repo, "nested"), { recursive: true });
  yield* spawner.string(ChildProcess.make("git", ["init", "-q", repo]));
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(root, path.join(root, "everyday"))),
  );
  const receiptPath = path.join(config.stateDir, "security-qualification.json");
  const receipt = yield* passedReceipt(program);
  yield* fs.writeFileString(receiptPath, JSON.stringify(receipt));
  const standIn = yield* makeStandInServer;
  const servers: Array<{
    pid: number;
    port: number;
    env: Record<string, unknown>;
    home: string;
  }> = [];

  const open = (
    behavior: StandInBehavior = {},
    {
      launchBrowser = () => Effect.void,
      standalone = true,
      tailscale = () => "missing",
      onStart = () => Effect.void,
    }: OpenOptions = {},
  ) =>
    openUntrustedRepo({ rawRepoPath: repo, openBrowser: true }).pipe(
      withTailscale(
        () => tailscale(servers.at(-1)?.port ?? 0),
        (command) => probes.push(command),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || !command.args.includes("--untrusted")) {
            return spawner.spawn(command);
          }
          const port = Number(command.args[command.args.indexOf("--port") + 1]);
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
                Effect.sync(() => servers.push({ pid, port, env, home: path.dirname(cwd) })),
              ),
              Effect.tap(onStart),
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
        Path: undefined,
        PATH: [path.join(repo, "nested"), hostEnv.PATH].join(windows ? ";" : ":"),
      }),
      Effect.provideService(HostProcess.WorkingDirectory, repo),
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
  const refusal = Effect.fnUntraced(function* (behavior?: StandInBehavior, options?: OpenOptions) {
    const { message } = yield* Effect.flip(open(behavior, options));
    assert.isNull(yield* standIn.registered, message);
    assert.notInclude((yield* TestConsole.logLines).join("\n"), "token=", message);
    for (const { pid, home } of servers) {
      assert.isFalse(isProcessAlive(pid), message);
      assert.isFalse(yield* fs.exists(home), message);
    }
    return message;
  });
  return { fs, path, repo, config, receipt, receiptPath, standIn, servers, probes, open, refusal };
});

it.live("opens one repository in a clean server, then removes it all when stopped", () =>
  Effect.gen(function* () {
    const { fs, path, repo, standIn, servers, probes, open } = yield* makeFixture;
    const opened = yield* Deferred.make<string>();
    const running = yield* open(
      {},
      {
        launchBrowser: (url) => Effect.asVoid(Deferred.succeed(opened, url)),
        tailscale: () => ({ stdout: "null" }),
      },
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
    const [probe] = probes;
    assert.strictEqual(probe?.options.cwd, path.join(server!.home, "home"));
    assert.isTrue(path.isAbsolute(probe!.command));
    assert.isNotTrue(probe?.options.extendEnv);
    assert.notInclude(JSON.stringify(probe?.options.env), SECRET);
    assert.notInclude(probe?.options.env?.PATH, repo);

    yield* Fiber.interrupt(running);
    assert.isFalse(isProcessAlive(server!.pid));
    assert.isFalse(yield* fs.exists(server!.home));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("keeps an opened server's unsaved work however the server stops by itself", () =>
  Effect.gen(function* () {
    const { fs, path, servers, open } = yield* makeFixture;
    const http = yield* HttpClient.HttpClient;
    yield* Effect.addFinalizer(() =>
      Effect.forEach(servers, ({ home }) => Effect.ignore(fs.remove(home, { recursive: true }))),
    );
    let closeStdin: Effect.Effect<void> = Effect.void;
    const stops: ReadonlyArray<readonly [string, (url: string) => Effect.Effect<void>]> = [
      ["exits cleanly", (url) => Effect.ignore(http.get(`${url}/stop`))],
      ["is killed", () => Effect.sync(() => process.kill(servers.at(-1)!.pid, "SIGKILL"))],
      // What it sees when the launcher is killed. Nothing else may end its stdin.
      ["loses its launcher", () => closeStdin],
    ];
    for (const [how, stop] of stops) {
      const { message } = yield* Effect.flip(
        open(
          {},
          {
            onStart: ({ stdin }) =>
              Effect.sync(() => {
                closeStdin = Stream.empty.pipe(Stream.run(stdin), Effect.orDie);
              }),
            launchBrowser: (url) => {
              const unsaved = path.join(servers.at(-1)!.home, "t3-home", "worktrees");
              return fs
                .makeDirectory(unsaved, { recursive: true })
                .pipe(
                  Effect.andThen(fs.writeFileString(path.join(unsaved, "unsaved.txt"), how)),
                  Effect.orDie,
                  Effect.andThen(stop(url)),
                );
            },
          },
        ),
      );
      const { home, pid } = servers.at(-1)!;
      assert.include(message, "stopped by itself", how);
      assert.include(message, home, how);
      assert.isFalse(isProcessAlive(pid), how);
      const unsaved = path.join(home, "t3-home", "worktrees", "unsaved.txt");
      assert.strictEqual(yield* fs.readFileString(unsaved), how);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("stops a server that fails its checks before it gets the repository or a link", () =>
  Effect.gen(function* () {
    const { fs, receipt, receiptPath, servers, refusal } = yield* makeFixture;
    const cases: ReadonlyArray<readonly [StandInBehavior, string | RegExp, OpenOptions?]> = [
      [{ exitCode: 78 }, "exit code 78"],
      [{ record: { untrustedMode: false } }, "did not start as the untrusted session"],
      [{ record: { pid: process.pid } }, "did not start as the untrusted session"],
      [{ record: { boundHost: "0.0.0.0" } }, "it listens on 0.0.0.0"],
      [{ record: { tailscaleServeEnabled: true } }, "Tailscale Serve is on"],
      [{ record: { serverVersion: "0.0.1" } }, "server version"],
      // `lsof` on macOS cannot tell a process without listeners from one it failed to read.
      [{ listens: false }, /has no TCP listener|has TCP listeners that could not all be read/],
      [{ leaksCredential: true }, "forbidden environment variable"],
      [{}, "Tailscale Serve forwards its port 443 here", { tailscale: tailscaleServes }],
      [{}, "Tailscale did not say", { tailscale: () => ({ exitCode: 1 }) }],
      [
        {},
        "No passed build qualification",
        {
          // What `t3 security qualify --retest` writes when it begins.
          onStart: () =>
            fs
              .writeFileString(
                receiptPath,
                JSON.stringify({ ...receipt, worktreeSkipVerified: false }),
              )
              .pipe(Effect.orDie),
        },
      ],
    ];
    for (const [behavior, reason, options] of cases) {
      const message = yield* refusal(behavior, options);
      if (typeof reason === "string") assert.include(message, reason);
      else assert.match(message, reason);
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
