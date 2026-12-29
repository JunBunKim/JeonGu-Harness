// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only node:http can set the proxy every client follows.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

// @types/node does not declare it yet.
const { setGlobalProxyFromEnv } = NodeHttp as typeof NodeHttp & {
  readonly setGlobalProxyFromEnv: (env: Record<string, string>) => () => void;
};

interface OpenOptions {
  readonly launchBrowser?: (
    url: string,
    confinement?: ExternalLauncher.LaunchConfinement,
  ) => Effect.Effect<void>;
  readonly standalone?: boolean;
  readonly tailscale?: () => TailscaleAnswer;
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
      withTailscale(tailscale, (command) => probes.push(command)),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || !command.args.includes("--untrusted")) {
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
        // xdg-open runs the program this names.
        BROWSER: path.join(repo, "nested", "browser"),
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
    let browser: ExternalLauncher.LaunchConfinement | undefined;
    const running = yield* open(
      {},
      {
        launchBrowser: (url, confinement) => {
          browser = confinement;
          return Effect.asVoid(Deferred.succeed(opened, url));
        },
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
    // Not the temporary home: a browser left running there would keep it from being removed.
    assert.strictEqual(browser?.cwd, path.parse(repo).root);
    assert.isNotEmpty(browser?.env.PATH);
    assert.notInclude(JSON.stringify(browser?.env), JSON.stringify(repo).slice(1, -1));
    assert.notInclude(JSON.stringify(browser?.env), SECRET);

    assert.isFalse(yield* standIn.stoppedCleanly);
    yield* Fiber.interrupt(running);
    assert.isTrue(yield* standIn.stoppedCleanly);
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

/**
 * `t3 security open` as its own program under the runtime's signal handling, with the stand-in for its
 * server. Windows cannot deliver a signal to be handled, so there a line on stdin raises it inside.
 */
const LAUNCHER = `
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

const { root, repo, baseDir, standIn } = JSON.parse(process.argv[1]);
const source = (file) => import(NodeUrl.pathToFileURL(NodePath.resolve("src", file)).href);
const ServerConfig = await source("config.ts");
const ManagedPolicy = await source("policy/ManagedPolicy.ts");
const ExternalLauncher = await source("process/externalLauncher.ts");
const ProcessRunner = await source("processRunner.ts");
const { withTailscale } = await source("testUtils/standInServer.ts");
const { openUntrustedRepo } = await source("security/openUntrusted.ts");

process.stdin.once("data", (signal) => process.emit(String(signal).trim(), String(signal).trim()));
let session;
Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const withStandIn = ChildProcessSpawner.make((command) => {
    if (!command.args.includes("--untrusted")) return spawner.spawn(command);
    const { command: program, args, options } = command;
    return spawner.spawn(ChildProcess.make(program, [...standIn, ...args], options)).pipe(
      Effect.tap(({ pid }) =>
        Effect.sync(() => (session = { pid, home: NodePath.dirname(options.cwd) })),
      ),
    );
  });
  const launchBrowser = () =>
    Effect.sync(() => process.stdout.write("OPENED " + JSON.stringify(session) + "\\n"));
  yield* openUntrustedRepo({ rawRepoPath: repo, openBrowser: true }).pipe(
    withTailscale(() => "missing"),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, withStandIn),
    Effect.provideService(HostProcess.IsExecutable, true),
    Effect.provideService(ExternalLauncher.ExternalLauncher, { launchBrowser }),
  );
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      ServerConfig.layerTest(root, baseDir),
      ManagedPolicy.layerTest(),
      ProcessRunner.layer,
      FetchHttpClient.layer,
      NetService.layer,
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  NodeRuntime.runMain,
);
`;

const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, home: Schema.String })),
);

it.live.each([
  { signal: "SIGTERM", outcome: "keeps", kept: true },
  { signal: "SIGINT", outcome: "removes", kept: false },
] as const)("$outcome an opened session that $signal ends", ({ signal, kept }) =>
  Effect.gen(function* () {
    const { fs, path, repo, config, standIn } = yield* makeFixture;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const input = JSON.stringify({
      root: path.dirname(repo),
      repo,
      baseDir: config.baseDir,
      standIn: standIn.args({}),
    });
    const launcher = yield* spawner.spawn(
      ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        ["--input-type=module", "-e", LAUNCHER, input],
        { cwd: path.resolve(import.meta.dirname, "../.."), stdin: "pipe", stderr: "ignore" },
      ),
    );
    const opened = yield* Deferred.make<string>();
    const output = yield* launcher.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.tap((line) =>
        line.startsWith("OPENED ") ? Deferred.succeed(opened, line.slice(7)) : Effect.void,
      ),
      Stream.runCollect,
      Effect.map((lines) => lines.join("\n")),
      Effect.forkScoped,
    );
    const { pid, home } = yield* Effect.raceFirst(
      Deferred.await(opened),
      Fiber.join(output).pipe(Effect.flatMap((text) => Effect.die(new Error(text)))),
    ).pipe(Effect.flatMap((text) => decodeSession(text)));
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })));
    assert.isTrue(isProcessAlive(pid));
    const unsaved = path.join(home, "t3-home", "worktrees", "unsaved.txt");
    yield* fs.makeDirectory(path.dirname(unsaved), { recursive: true });
    yield* fs.writeFileString(unsaved, "work");

    if (yield* HostProcess.isWindows) {
      yield* Stream.make(signal).pipe(Stream.encodeText, Stream.run(launcher.stdin));
    } else {
      yield* Effect.sync(() => process.kill(launcher.pid, signal));
    }
    const printed = yield* Fiber.join(output);
    assert.isFalse(isProcessAlive(pid));
    assert.isTrue(yield* standIn.stoppedCleanly);
    assert.strictEqual(yield* fs.exists(home), kept);
    assert.strictEqual(printed.includes(`kept in ${home}`), kept);
    if (kept) assert.strictEqual(yield* fs.readFileString(unsaved), "work");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("signs in to its server directly while a proxy is set for every request", () =>
  Effect.gen(function* () {
    const { standIn, open } = yield* makeFixture;
    const http = yield* HttpClient.HttpClient;
    // As NODE_USE_ENV_PROXY=1 does at startup, with nothing exempted.
    yield* Effect.acquireRelease(
      Effect.sync(() => setGlobalProxyFromEnv({ HTTP_PROXY: "http://127.0.0.1:9" })),
      (restore) => Effect.sync(restore),
    );
    const opened = yield* Deferred.make<string>();
    const running = yield* open(
      {},
      { launchBrowser: (url) => Effect.asVoid(Deferred.succeed(opened, url)) },
    ).pipe(Effect.forkScoped);
    const url = yield* Effect.raceFirst(
      Deferred.await(opened),
      Fiber.join(running).pipe(Effect.as("stopped early")),
    );
    assert.isTrue((yield* standIn.registered)?.signedIn);
    // The proxy really was in the way.
    yield* Effect.flip(http.get(url));
    yield* Fiber.interrupt(running);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("stops a server that fails its checks before it gets the repository or a link", () =>
  Effect.gen(function* () {
    const { fs, receipt, receiptPath, servers, refusal } = yield* makeFixture;
    const cases: ReadonlyArray<readonly [StandInBehavior, string, OpenOptions?]> = [
      [{ exitCode: 78 }, "exit code 78"],
      [{ record: { untrustedMode: false } }, "did not start as the untrusted session"],
      [{ record: { pid: process.pid } }, "did not start as the untrusted session"],
      // Stands for every check that preflight.test.ts covers.
      [{ leaksCredential: true }, "forbidden environment variable"],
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
      assert.include(yield* refusal(behavior, options), reason);
    }
    assert.lengthOf(servers, cases.length);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("creates no session when the temporary folder is inside the repository", () =>
  Effect.gen(function* () {
    const { fs, path, repo, servers, open } = yield* makeFixture;
    const temp = path.join(repo, "nested");
    const created: Array<string | undefined> = [];
    const watched: FileSystem.FileSystem = {
      ...fs,
      makeTempDirectory: (options) => {
        created.push(options?.directory ?? "the temporary folder");
        return fs.makeTempDirectory(options);
      },
      makeDirectory: (folder, options) => {
        created.push(folder);
        return fs.makeDirectory(folder, options);
      },
      writeFileString: (file, contents, options) => {
        created.push(file);
        return fs.writeFileString(file, contents, options);
      },
    };
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    // Windows finds the same folder in any case.
    const windows = yield* HostProcess.isWindows;
    for (const name of ["TEMP", "TMP", "TMPDIR"]) {
      vi.stubEnv(name, windows ? temp.toUpperCase() : temp);
    }
    const { message } = yield* Effect.flip(open()).pipe(
      Effect.provideService(FileSystem.FileSystem, watched),
    );
    assert.include(message, "is inside the repository");
    // A session folder made and then removed would still have been there for a moment.
    assert.isEmpty(created);
    assert.isEmpty(yield* fs.readDirectory(temp));
    assert.isEmpty(servers);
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
