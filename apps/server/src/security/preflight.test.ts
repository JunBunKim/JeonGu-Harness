import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  makeStandInServer,
  passedReceipt,
  tailscaleServes,
  withTailscale,
  type StandInBehavior,
  type TailscaleAnswer,
} from "../testUtils/standInServer.ts";
import { runSecurityPreflight, SecurityCheckError } from "./preflight.ts";
import { readProcessImage } from "./processInspection.ts";
import { resolveProcessQualificationTarget } from "./qualify.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

/**
 * A home that passes: Node, standing in for a qualified `t3`, runs the server. It is not a fresh
 * copy, since macOS reports start times in whole seconds and could place one before its own file.
 */
const makeHome = Effect.fnUntraced(function* (options: { readonly program?: string } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }));
  const program = options.program ?? (yield* HostProcess.ExecutablePath);
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(root, path.join(root, "home"))),
  );
  const standIn = yield* makeStandInServer;
  const receipt = yield* passedReceipt(program);
  const receiptPath = path.join(config.stateDir, "security-qualification.json");
  const writeJson = (file: string, value: unknown) =>
    fs.writeFileString(file, JSON.stringify(value));
  yield* writeJson(receiptPath, receipt);
  yield* writeJson(config.settingsPath, { worktreeSubmodules: "none" });

  let tailscale: TailscaleAnswer = "missing";
  const probes: Array<ChildProcess.StandardCommand> = [];
  const withHomeTailscale = withTailscale(
    () => tailscale,
    (command) => probes.push(command),
  );
  const preflight = runSecurityPreflight().pipe(
    withHomeTailscale,
    Effect.provideService(ServerConfig.ServerConfig, config),
    Effect.provide(ManagedPolicy.layerTest()),
  );
  return {
    fs,
    config,
    program,
    receipt,
    receiptPath,
    writeJson,
    preflight,
    /** What `security preflight` prints for this home. */
    printed: runCliWith(["security", "preflight", "--base-dir", config.baseDir]).pipe(
      withHomeTailscale,
      Effect.andThen(TestConsole.logLines),
      Effect.map((lines) => lines.join("\n")),
      Effect.provide(Layer.merge(FetchHttpClient.layer, Layer.fresh(TestConsole.layer))),
    ),
    probes,
    setTailscale: (answer: TailscaleAnswer) => {
      tailscale = answer;
    },
    refusal: Effect.flip(preflight).pipe(Effect.map(({ message }) => message)),
    start: Effect.fnUntraced(function* (behavior: StandInBehavior = {}) {
      const port = yield* net.reserveLoopbackPort("127.0.0.1");
      const server = yield* spawner.spawn(
        ChildProcess.make(
          program,
          [...standIn.args(behavior), "--base-dir", config.baseDir, "--port", String(port)],
          // Only these, so a credential of whoever runs the tests stays out.
          { env: { SystemRoot: hostEnv.SystemRoot, PATH: hostEnv.PATH }, stdin: "ignore" },
        ),
      );
      yield* server.stdout.pipe(Stream.take(1), Stream.runDrain);
      return { pid: Number(server.pid), port };
    }),
  };
});

it.live("passes a safe server, and refuses each unsafe setting, record and receipt", () =>
  Effect.gen(function* () {
    const {
      fs,
      config,
      program,
      receipt,
      receiptPath,
      writeJson,
      preflight,
      printed,
      refusal,
      start,
    } = yield* makeHome();
    assert.include(yield* refusal, "No JeonGu server is running");
    const server = yield* start();
    const passed = yield* preflight;
    assert.deepInclude(passed, server);
    assert.isAtLeast(passed.processCount, 1);
    assert.include(yield* printed, "use `jeongu security open <path>`");

    /** Refusals with one file changed, which is then put back. */
    const refuses = Effect.fnUntraced(function* (
      file: string,
      changes: ReadonlyArray<readonly [change: Record<string, unknown> | string, reason: string]>,
    ) {
      const saved = yield* fs.readFileString(file);
      for (const [change, reason] of changes) {
        yield* typeof change === "string"
          ? fs.writeFileString(file, change)
          : writeJson(file, { ...JSON.parse(saved), ...change });
        assert.include(yield* refusal, reason, JSON.stringify(change));
      }
      yield* fs.remove(file);
      assert.isNotEmpty(yield* refusal);
      yield* fs.writeFileString(file, saved);
    });
    const provider = (name: string) => ({
      providerInstances: {
        codex: { driver: "codex", environment: [{ name, value: "stand-in-secret" }] },
      },
    });
    yield* refuses(config.settingsPath, [
      ["{", "could not be read"],
      [{ providerInstances: { "not an id!": {} } }, "could not be read"],
      [{ worktreeSubmodules: null }, "New worktrees may check out submodules"],
      [{ worktreeSubmodules: "recursive" }, "New worktrees may check out submodules"],
      [
        { projectSettingsOverrides: { risky: { worktreeSubmodules: "top-level" } } },
        "Project risky checks out submodules",
      ],
      [provider("GH_TOKEN"), "Provider codex gives its agents GH_TOKEN"],
      [provider("github_token"), "Provider codex gives its agents github_token"],
      [provider("ssh_auth_sock"), "Provider codex gives its agents ssh_auth_sock"],
    ]);
    yield* refuses(config.serverRuntimeStatePath, [
      [{ boundHost: "0.0.0.0" }, "it listens on 0.0.0.0"],
      [{ boundHost: null }, "an address it did not record"],
      [{ tailscaleServeEnabled: true }, "Tailscale Serve is on"],
      [
        { connectTunnel: { pid: 1, hostname: "a.example.com", unreachable: false } },
        "T3 Connect is on",
      ],
      [{ port: server.port === 1 ? 2 : 1 }, "is not listening on the expected port"],
      [{ serverVersion: "0.0.1" }, "server version"],
      [
        { managedPolicy: { source: "s", organization: "o", fingerprint: "other" } },
        "did not load the installed managed policy",
      ],
    ]);
    yield* refuses(receiptPath, [
      ["{", "Run `jeongu security qualify` first."],
      [{ worktreeSkipVerified: false }, "No passed build qualification"],
      [{ artifactPath: `${program}.old` }, "Run `jeongu security qualify` with the build you use."],
      [{ artifactSha256: receipt.artifactSha256.replace(/^./, "x") }, "qualification: artifact."],
      [{ fixtureDigest: "older" }, "qualification: fixture."],
    ]);

    assert.strictEqual((yield* preflight).pid, server.pid);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("refuses a record written before its process began, as when a pid is used again", () =>
  Effect.gen(function* () {
    const { fs, config, writeJson, preflight, start } = yield* makeHome();
    const { pid } = yield* start();
    const { createTimeMs } = yield* readProcessImage(pid);
    const record = JSON.parse(yield* fs.readFileString(config.serverRuntimeStatePath));
    const startedAt = (value: string) =>
      writeJson(config.serverRuntimeStatePath, { ...record, startedAt: value });
    const at = (epochMillis: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

    yield* startedAt(at(createTimeMs));
    assert.strictEqual((yield* preflight).pid, pid);
    for (const stale of [at(createTimeMs - 1), "2020-01-01T00:00:00.000Z", "not a date"]) {
      yield* startedAt(stale);
      const error = yield* Effect.flip(preflight);
      assert.instanceOf(error, SecurityCheckError, stale);
      assert.include(error.message, "before the process", stale);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("refuses a server older than its program, or running another one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-copy-" }));
    // The space makes Windows quote the program in its command line.
    const program = path.join(root, "a build", (yield* HostProcess.isWindows) ? "t3.exe" : "t3");
    yield* fs.makeDirectory(path.dirname(program));
    yield* fs.copyFile(yield* HostProcess.ExecutablePath, program);
    // Seconds since 1970, in the year 2096.
    yield* fs.utimes(program, 4_000_000_000, 4_000_000_000);
    const { config, refusal, start, writeJson } = yield* makeHome({ program });
    yield* start();
    assert.include(yield* refusal, "artifact newer than the running server");
    // This test runner is alive, but it is not the qualified program.
    const record = JSON.parse(yield* fs.readFileString(config.serverRuntimeStatePath));
    yield* writeJson(config.serverRuntimeStatePath, { ...record, pid: process.pid });
    assert.include(yield* refusal, "The qualified build is");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("refuses a server without a listener, and one whose agent holds a credential", () =>
  Effect.gen(function* () {
    const { refusal, start } = yield* makeHome();
    yield* Effect.scoped(start({ listens: false }).pipe(Effect.andThen(refusal))).pipe(
      // `lsof` on macOS cannot tell a process without listeners from one it failed to read.
      Effect.map((message) =>
        assert.match(message, /has no TCP listener|has TCP listeners that could not all be read/),
      ),
    );
    yield* Effect.scoped(start({ leaksCredential: true }).pipe(Effect.andThen(refusal))).pipe(
      Effect.map((message) => {
        assert.include(message, "forbidden environment variable");
        assert.notInclude(message, "stand-in-secret");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("refuses a server that Tailscale forwards to, or may, whatever the server recorded", () =>
  Effect.gen(function* () {
    const { preflight, refusal, setTailscale, start } = yield* makeHome();
    const { pid, port } = yield* start();
    for (const safe of [
      "missing",
      { stdout: "null" },
      tailscaleServes(port === 1 ? 2 : 1),
      { stderr: "Tailscale is stopped.", exitCode: 1 },
    ] satisfies ReadonlyArray<TailscaleAnswer>) {
      setTailscale(safe);
      assert.strictEqual((yield* preflight).pid, pid, JSON.stringify(safe));
    }
    setTailscale(tailscaleServes(port));
    assert.include(yield* refusal, "Tailscale Serve forwards its port 443 here");
    for (const unclear of [
      { stdout: "not json" },
      { stderr: "access denied", exitCode: 1 },
      { stderr: "something new", exitCode: 1 },
    ]) {
      setTailscale(unclear);
      assert.include(yield* refusal, "Tailscale did not say", JSON.stringify(unclear));
    }
    // Without its command, only the absence of its daemon shows that nothing forwards.
    for (const daemon of ["tailscaled.exe", "IPNExtension", ".tailscaled-wrap"]) {
      setTailscale({ runningWithoutCli: ["node", daemon] });
      assert.include(yield* refusal, "Tailscale is running", daemon);
    }
    setTailscale({ runningWithoutCli: null });
    assert.include(yield* refusal, "processes could not all be listed");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks Tailscale without the caller's folder, PATH or secrets", () =>
  Effect.gen(function* () {
    const { fs, config, preflight, probes, setTailscale, start } = yield* makeHome();
    const path = yield* Path.Path;
    const hostEnv = yield* HostProcess.Environment;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-caller-" }));
    const [repo, tools] = [path.join(root, "repo"), path.join(root, "tools")];
    const [work, planted] = [path.join(repo, "src"), path.join(repo, "bin")];
    yield* Effect.forEach([path.join(repo, ".git"), work, planted, tools], (folder) =>
      fs.makeDirectory(folder, { recursive: true }),
    );
    yield* start();
    setTailscale({ stdout: "null" });
    yield* preflight.pipe(
      Effect.provideService(HostProcess.WorkingDirectory, work),
      Effect.provideService(HostProcess.Environment, {
        ...hostEnv,
        Path: undefined,
        PATH: [planted, ".", tools].join((yield* HostProcess.isWindows) ? ";" : ":"),
        TS_AUTHKEY: "stand-in-secret",
      }),
    );
    const [probe] = probes;
    assert.strictEqual(probe?.options.cwd, path.parse(config.stateDir).root);
    assert.isTrue(path.isAbsolute(probe!.command));
    assert.strictEqual(probe?.options.env?.PATH, tools);
    assert.isNotTrue(probe?.options.extendEnv);
    assert.notInclude(JSON.stringify(probe?.options.env), "stand-in-secret");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

// Listening on every address for real makes Windows ask the user about its firewall.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "checks every address the system lists, whatever the server recorded",
  () =>
    Effect.gen(function* () {
      const { refusal, setTailscale, start } = yield* makeHome();
      const { pid, port } = yield* start();
      const refusalWith = (...addresses: ReadonlyArray<string>) =>
        refusal.pipe(
          Effect.provideService(WindowsTcpListeners.NativeBinding, null),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: ({ args }) =>
              Effect.succeed({
                stdout: args.includes("tcpv6")
                  ? ""
                  : addresses
                      .map((address) => `  TCP  ${address}  0.0.0.0:0  LISTENING  ${pid}\r\n`)
                      .join(""),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          }),
        );
      assert.include(
        yield* refusalWith(`127.0.0.1:${port}`, "0.0.0.0:9"),
        "listening on an address other computers can reach",
      );
      // Tailscale names this address 127.0.0.1.
      setTailscale(tailscaleServes(port));
      assert.include(
        yield* refusalWith(`[::ffff:127.0.0.1]:${port}`),
        "Tailscale Serve forwards its port 443 here",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "takes a process for the desktop server only when it starts that server's own files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-" }));
      const executablePath = path.join(root, "JeonGu.exe");
      const asar = path.join(root, "resources", "server.asar");
      yield* fs.makeDirectory(path.dirname(asar));
      yield* fs.writeFileString(executablePath, "");
      yield* fs.writeFileString(asar, "");
      const entry = path.join(asar, "apps", "server", "dist", "bin.mjs");
      const cache = path.join(root, "resources", "app.asar", "compileCache.cjs");
      const artifact = (...args: ReadonlyArray<string>) =>
        resolveProcessQualificationTarget({ executablePath, args }).pipe(
          Effect.map(({ artifactPath }) => artifactPath),
        );
      assert.strictEqual(yield* artifact("--require", cache, entry, "--bootstrap-fd", "3"), asar);
      assert.strictEqual(yield* artifact(entry, "serve"), asar);
      for (const args of [
        [],
        ["other.mjs", entry],
        ["--import", cache, entry],
        ["--require", path.join(root, "elsewhere.cjs"), entry],
        ["--require", path.join(root, "resources", "..", "elsewhere.cjs"), entry],
      ]) {
        assert.strictEqual(yield* artifact(...args), executablePath, args.join(" "));
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
);
