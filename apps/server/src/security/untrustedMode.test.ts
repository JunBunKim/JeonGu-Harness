// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a junction.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  resolveSpawnCommand,
  SpawnExecutableResolution,
  WindowsShellEnvironment,
} from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Runtime from "effect/Runtime";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { fixPath, PosixShellProbe, refreshWindowsPath } from "../os-jank.ts";
import { providerHostEnvironment, unmanagedProviders } from "../policy/managedProviders.ts";
import { withoutProtectedVariables } from "../policy/untrustedPolicy.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { awaitServerRuntimeState } from "./qualify.ts";
import {
  mayBeOnPath,
  resolveSafeGitExecutable,
  UntrustedRepoPath,
  validateUntrustedRepoPath,
} from "./untrustedPath.ts";
import {
  assertNoAmbientCredentials,
  enterUntrustedMode,
  pathForAuditedGit,
  probeGitWrapper,
  writeGitWrapper,
} from "./untrustedMode.ts";

it.effect("exits 78 while any spelling of a Git credential is in the environment", () =>
  Effect.gen(function* () {
    const start = (environment: NodeJS.ProcessEnv) =>
      Effect.provideService(assertNoAmbientCredentials, HostProcess.Environment, environment);
    for (const name of ["SSH_AUTH_SOCK", "GITHUB_TOKEN", "GH_TOKEN", "gh_Token"]) {
      const error = yield* Effect.flip(start({ PATH: "/bin", [name]: "secret" }));
      assert.include(error.message, name);
      assert.notInclude(error.message, "secret");
      assert.equal(error[Runtime.errorExitCode], 78);
    }
    yield* start({ PATH: "/bin", GITHUB_ACTIONS: "true" });
  }),
);

it.effect("drops every other folder with a Git, except /usr/bin itself off Windows", () =>
  Effect.gen(function* () {
    const wrapper = "/state/untrusted/bin/git";
    const posix = [
      "/usr/local/bin:/usr/bin:/opt/homebrew/bin:/link-to-usr-bin:/opt/tools:/unreadable",
      wrapper,
      "/state/untrusted/bin:/usr/bin:/opt/tools",
    ] as const;
    for (const [platform, scrubbed, git, expected] of [
      ["linux", ...posix],
      ["darwin", ...posix],
      [
        "win32",
        "/usr/bin;C:/other;C:/git;C:/tools;/unreadable",
        "C:/git/git.exe",
        "C:/git;C:/tools",
      ],
    ] as const) {
      const hardened = yield* pathForAuditedGit(scrubbed, git).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      assert.equal(hardened, expected, platform);
    }
  }).pipe(
    Effect.provide(
      Layer.merge(
        Path.layer,
        FileSystem.layerNoop({
          exists: (file) =>
            file.startsWith("/unreadable")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                  }),
                )
              : Effect.succeed(/\/git(?:\.exe)?$/u.test(file) && !file.includes("/tools/")),
        }),
      ),
    ),
  ),
);

it.effect("refuses a Git wrapper that cannot run", () =>
  Effect.gen(function* () {
    const commands: Array<ChildProcess.Command> = [];
    const spawner = (exit: number | null) =>
      ChildProcessSpawner.make((command) => {
        commands.push(command);
        return exit === null
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(exit),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
      });
    const probe = (exit: number | null) =>
      probeGitWrapper("/state/untrusted", "/state/untrusted/bin/git", { PATH: "/usr/bin" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(exit)),
      );
    yield* probe(0);
    // By its path: a bare `git` that a noexec mount refuses is looked up further along PATH.
    assert.nestedPropertyVal(commands[0], "command", "/state/untrusted/bin/git");
    for (const exit of [126, 127, null]) {
      assert.equal((yield* Effect.flip(probe(exit)))._tag, "UntrustedModeError", String(exit));
    }
  }),
);

it.effect("fixes a shell's startup files only off Windows", () =>
  Effect.gen(function* () {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const host = { PATH: "/scrubbed" };
      HostProcess.sealEnvironment(host);
      const mayOverride = yield* HostProcess.mayOverrideEnvironment.pipe(
        Effect.provideService(HostProcess.Environment, host),
        Effect.provideService(HostProcess.Platform, platform),
      );
      const names = ["PATH", "GIT_DIR", "ENV", "bash_env", "KEPT"];
      const free = platform === "win32" ? ["ENV", "bash_env", "KEPT"] : ["KEPT"];
      assert.deepEqual(names.filter(mayOverride), free, platform);

      // Provider settings follow the same rule, both when read and when saved.
      const providers = withoutProtectedVariables(unmanagedProviders, platform);
      const id = ProviderInstanceId.make("codex_work");
      const withVariables = (variables: ReadonlyArray<string>) => ({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("codex"),
            environment: variables.map((name) => ({ name, value: "x", sensitive: false })),
          },
        },
      });
      const read = providers.applyLimits(withVariables(names)).providerInstances[id]?.environment;
      assert.deepEqual(
        read?.map(({ name }) => name),
        free,
        platform,
      );
      for (const name of names) {
        const verdict = providers.vetWrite(DEFAULT_SERVER_SETTINGS, withVariables([name]));
        assert.equal(verdict._tag, free.includes(name) ? "Allowed" : "Locked", platform + name);
      }
    }
  }),
);

it.effect("keeps split folders off PATH and heeds case only on Linux", () =>
  Effect.gen(function* () {
    for (const [platform, repo, folder, allowed] of [
      ["linux", "/r/repo", "/r/REPO/sub/bin", true],
      ["linux", "/r/repo", "/r/a:b/bin", false],
      ["darwin", "/r/repo", "/r/REPO/sub/bin", false],
      ["win32", "C:\\r\\repo", "C:\\r\\REPO\\bin", false],
    ] as const) {
      const verdict = yield* mayBeOnPath(folder, UntrustedRepoPath.make(repo)).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      assert.equal(verdict, allowed, `${platform} ${folder}`);
    }
  }),
);

it.layer(NodeServices.layer)("enterUntrustedMode", (it) => {
  const makeFixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "untrusted-" }));
    const repo = path.join(root, "repo");
    const tools = path.join(repo, "bin");
    yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
    yield* fs.makeDirectory(tools);
    const { PATH: hostPath = "" } = yield* HostProcess.Environment;
    const windows = yield* HostProcess.isWindows;
    const environment: NodeJS.ProcessEnv = {
      [windows ? "Path" : "PATH"]: [tools, hostPath].join(windows ? ";" : ":"),
      GIT_DIR: "/elsewhere",
      git_ssh_command: "evil",
      GIT_CONFIG_COUNT: "1",
      T3CODE_LAN: "true",
      ENV: "/evil/startup",
      bash_env: "/evil/startup",
    };
    const configFor = (home: string) =>
      Effect.gen(function* () {
        const baseDir = path.join(root, home);
        return {
          ...(yield* ServerConfig.ServerConfig),
          baseDir,
          ...(yield* ServerConfig.deriveServerPaths(baseDir, undefined)),
        };
        // The test layer prepares its own folder, so `home` stays as the test left it.
      }).pipe(Effect.provide(ServerConfig.layerTest(root, path.join(root, "template"))));
    const enter = (rawRepoPath: string, home = "home") =>
      configFor(home).pipe(
        Effect.flatMap((config) => enterUntrustedMode(config, rawRepoPath)),
        Effect.provideService(HostProcess.Environment, environment),
      );
    return { fs, path, root, repo, tools, environment, configFor, enter };
  });

  it.effect("hardens the whole process, and nothing puts the raw PATH back", () =>
    Effect.gen(function* () {
      const { repo, tools, environment, enter } = yield* makeFixture;
      const windows = yield* HostProcess.isWindows;
      const config = yield* enter(repo);
      assert.equal(config.untrustedRepoPath, repo);

      const names = Object.keys(environment);
      assert.deepEqual(
        names.filter((name) => name.toUpperCase() === "PATH"),
        ["PATH"],
      );
      assert.notInclude(environment.PATH, tools);
      assert.isFalse(names.includes("GIT_DIR") || names.includes("git_ssh_command"));
      // Off Windows, Git starts through /bin/sh, which can read these.
      assert.equal(names.includes("ENV"), windows);
      assert.equal(names.includes("bash_env"), windows);
      assert.isAbove(Number(environment.GIT_CONFIG_COUNT), 1);
      assert.equal(environment.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(environment.T3CODE_LAN, "false");
      assert.equal(environment.T3CODE_TELEMETRY_ENABLED, "false");

      const hardened = { ...environment };
      yield* fixPath().pipe(
        Effect.andThen(refreshWindowsPath()),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({ PATH: tools })),
        Effect.provideService(PosixShellProbe, () => Effect.die("the login shell was read")),
      );
      assert.deepEqual(environment, hardened);

      // Drivers build on this copy instead of the environment itself.
      const driverHost = providerHostEnvironment(
        { organization: "Untrusted mode", lockedSettings: [] },
        environment,
      );
      const overrides = {
        PATH: tools,
        GIT_CONFIG_COUNT: "0",
        GIT_SSH_COMMAND: "evil",
        ENV: "/evil/override",
        BASH_ENV: "/evil/override",
        KEPT: "yes",
      };
      const launched = yield* mergeProviderInstanceEnvironment(
        Object.entries(overrides).map(([name, value]) => ({ name, value, sensitive: false })),
        driverHost,
      ).pipe(
        Effect.flatMap((merged) => withVendorCliInstallPath(merged)),
        Effect.provideService(HostProcess.Environment, driverHost),
      );
      assert.equal(launched.PATH, hardened.PATH);
      assert.equal(launched.GIT_CONFIG_COUNT, hardened.GIT_CONFIG_COUNT);
      assert.isUndefined(launched.GIT_SSH_COMMAND);
      for (const name of ["ENV", "BASH_ENV"]) {
        assert.equal(launched[name], windows ? "/evil/override" : undefined, name);
      }
      assert.equal(launched.KEPT, "yes");
    }),
  );

  it.effect("refuses a data folder that a link leads out of, before changing anything", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo, environment, configFor, enter } = yield* makeFixture;
      const [home, elsewhere] = [path.join(root, "linked"), path.join(root, "elsewhere")];
      const config = yield* configFor("linked");
      const upload = path.join(config.attachmentsDir, "stale.part");
      yield* TestClock.adjust("2 hours");
      for (const linked of [
        ".",
        "worktrees",
        "userdata",
        "userdata/attachments",
        "userdata/untrusted",
      ]) {
        const link = path.join(home, linked);
        yield* fs.makeDirectory(path.join(elsewhere, linked), { recursive: true });
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* Effect.promise(() =>
          NodeFSP.symlink(path.join(elsewhere, linked), link, "junction"),
        );
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fs.writeFileString(upload, "kept");
        yield* fs.utimes(upload, 0, 0);
        yield* fs.chmod(config.stateDir, 0o755);
        const state = Effect.all([
          Effect.forEach([home, elsewhere], (folder) =>
            fs.readDirectory(folder, { recursive: true }),
          ),
          Effect.map(fs.stat(config.stateDir), ({ mode }) => mode),
        ]);
        const before = yield* state;

        const refusal = yield* Effect.flip(enter(repo, "linked"));
        assert.propertyVal(refusal, "reason", "reparse-point", linked);
        yield* runCliWith(["serve", "--untrusted", repo, "--base-dir", home, "--port", "1"], {
          version: "0.0.0",
        }).pipe(
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provide(Layer.mergeAll(NodeCrypto.layer, NetService.layer, FetchHttpClient.layer)),
          Effect.flip,
        );
        assert.deepEqual(yield* state, before, linked);

        // Preparing this same folder would have deleted the upload.
        yield* ServerConfig.ensureServerDirectories(config);
        assert.isFalse(yield* fs.exists(upload), linked);
        yield* Effect.promise(() => NodeFSP.unlink(link));
        yield* fs.remove(home, { recursive: true, force: true });
        yield* fs.remove(elsewhere, { recursive: true });
      }
    }),
  );

  it.effect("runs Git only from the file it audited, whatever stands before it on PATH", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo, environment, enter } = yield* makeFixture;
      const windows = yield* HostProcess.isWindows;
      const key = windows ? "Path" : "PATH";
      const wrapper = path.join(root, "wrapper");
      const plain = path.join(root, "plain");
      yield* fs.makeDirectory(wrapper);
      yield* fs.makeDirectory(plain);
      // The audit passes over this one, but a spawn would take it.
      if (windows) yield* fs.writeFileString(path.join(wrapper, "git.cmd"), "@echo off");
      else yield* fs.symlink("/bin/true", path.join(wrapper, "git"));
      const hostPath = environment[key];
      environment[key] = [wrapper, plain, hostPath].join(windows ? ";" : ":");
      yield* enter(repo);

      const spawned = yield* resolveSpawnCommand("git", [], { env: environment });
      const audited = yield* resolveSafeGitExecutable(
        environment.PATH ?? "",
        yield* validateUntrustedRepoPath(repo),
      );
      assert.isFalse(spawned.shell);
      if (windows) assert.equal(spawned.command.toLowerCase(), audited.toLowerCase());
      const folders = (environment.PATH ?? "").split(windows ? ";" : ":");
      assert.equal(folders[0], path.dirname(audited));
      assert.notInclude(folders, wrapper);
      assert.include(folders, plain);
      if (!windows) assert.include(folders, "/usr/bin");

      environment[key] = hostPath;
      const swapped = yield* Effect.flip(
        enter(repo, "swapped").pipe(
          Effect.provideService(SpawnExecutableResolution, () => path.join(wrapper, "git.cmd")),
        ),
      );
      assert.include(swapped.message, "Git commands would run");
    }),
  );

  it.effect("puts no Git wrapper where the repository or a split PATH decides what runs", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo } = yield* makeFixture;
      const repoRoot = yield* validateUntrustedRepoPath(repo);
      const split = path.join(root, (yield* HostProcess.isWindows) ? "a;b" : "a:b");
      const inside = path.join(repo, "sub");
      const sibling = `${repo}-outside`;
      for (const folder of [split, inside, sibling]) yield* fs.makeDirectory(folder);
      const listing = fs.readDirectory(root, { recursive: true });
      const before = yield* listing;
      for (const folder of [split, inside, repo]) {
        const refusal = yield* Effect.flip(writeGitWrapper(folder, "/usr/bin/git", repoRoot));
        assert.equal(refusal._tag, "UntrustedModeError", folder);
        assert.deepEqual(yield* listing, before, folder);
      }
      assert.equal(
        yield* writeGitWrapper(sibling, "/usr/bin/git", repoRoot),
        path.join(sibling, "bin", "git"),
      );
    }),
  );

  it.effect("refuses, off Windows, a data folder in the repository before touching it", () =>
    Effect.gen(function* () {
      const { fs, root, repo, enter } = yield* makeFixture;
      // Windows puts no folder of its own on PATH.
      if (yield* HostProcess.isWindows) {
        yield* enter(repo, "repo/sub");
        return;
      }
      const listing = fs.readDirectory(repo, { recursive: true });
      const before = yield* listing;
      for (const [platform, home] of [
        ["linux", "repo"],
        ["linux", "repo/sub"],
        ["darwin", "REPO/sub"],
      ] as const) {
        const refusal = yield* Effect.flip(
          enter(repo, home).pipe(Effect.provideService(HostProcess.Platform, platform)),
        );
        assert.equal(refusal._tag, "UntrustedModeError", home);
        assert.deepEqual(yield* listing, before, home);
      }
      assert.notInclude(yield* fs.readDirectory(root), "REPO");
      yield* enter(repo, "repo-outside");
    }),
  );

  it.effect("exits 78, off Windows, for a data folder that PATH would split", () =>
    Effect.gen(function* () {
      const { fs, root, repo, enter } = yield* makeFixture;
      for (const platform of ["linux", "darwin"] as const) {
        const refusal = yield* Effect.flip(
          enter(repo, "a:b").pipe(Effect.provideService(HostProcess.Platform, platform)),
        );
        assert(refusal._tag === "UntrustedModeError", `${platform} ${refusal._tag}`);
        assert.equal(refusal[Runtime.errorExitCode], 78);
        // Windows would name the folder `a` and keep the rest as a stream.
        const beside = yield* fs.readDirectory(root);
        assert.isFalse(beside.includes("a:b") || beside.includes("a"), platform);
      }
    }),
  );

  it.effect("wraps any audited Git path that one line of shell can hold", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo } = yield* makeFixture;
      const repoRoot = yield* validateUntrustedRepoPath(repo);
      const wrapper = yield* writeGitWrapper(root, "/opt/it's $(a) git/bin/git", repoRoot);
      assert.equal(wrapper, path.join(root, "bin", "git"));
      assert.equal(
        yield* fs.readFileString(wrapper),
        `#!/bin/sh\nexec '/opt/it'\\''s $(a) git/bin/git' "$@"\n`,
      );
      for (const [index, character] of ["\0", "\r", "\n"].entries()) {
        const folder = path.join(root, `refused-${index}`);
        yield* fs.makeDirectory(folder);
        const refusal = yield* Effect.flip(
          writeGitWrapper(folder, `/opt/${character}/git`, repoRoot),
        );
        assert.equal(refusal._tag, "UntrustedModeError");
        assert.isFalse(yield* fs.exists(path.join(folder, "bin", "git")));
      }
      // The folder is taken, as when the wrapper cannot be written.
      assert.equal(
        (yield* Effect.flip(writeGitWrapper(root, "/usr/bin/git", repoRoot)))._tag,
        "UntrustedModeError",
      );
    }),
  );

  it.effect("serves until the pipe its launcher holds ends", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo, environment } = yield* makeFixture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const net = yield* NetService.NetService;
      const { SystemRoot } = yield* HostProcess.Environment;
      const git = yield* resolveSafeGitExecutable(
        environment.Path ?? environment.PATH ?? "",
        yield* validateUntrustedRepoPath(repo),
      );
      // A server looks on PATH for agents and Tailscale and starts what it finds, so it gets Git
      // alone. Elsewhere than on Windows, Git shares its folder with every other program.
      let gitFolder = path.dirname(git);
      if (!(yield* HostProcess.isWindows)) {
        gitFolder = path.join(root, "git-only");
        yield* fs.makeDirectory(gitFolder);
        yield* fs.writeFileString(path.join(gitFolder, "git"), `#!/bin/sh\nexec "${git}" "$@"\n`, {
          mode: 0o755,
        });
      }
      const baseDir = path.join(root, "served");
      const port = yield* net.reserveLoopbackPort("127.0.0.1");
      const server = yield* spawner.spawn(
        ChildProcess.make(
          yield* HostProcess.ExecutablePath,
          [
            path.resolve(import.meta.dirname, "../bin.ts"),
            "serve",
            "--port",
            String(port),
            "--base-dir",
            baseDir,
            "--untrusted",
            repo,
          ],
          {
            cwd: root,
            env: {
              SystemRoot,
              PATH: gitFolder,
              HOME: root,
              USERPROFILE: root,
              T3CODE_UNTRUSTED_STOP_ON_STDIN_EOF: "1",
            },
            stdin: "pipe",
            stdout: "ignore",
            stderr: "ignore",
          },
        ),
      );
      const record = path.join(baseDir, "userdata", "server-runtime.json");
      const { pid } = yield* awaitServerRuntimeState(server, record);
      assert.isTrue(isProcessAlive(pid));
      yield* Stream.empty.pipe(Stream.run(server.stdin));
      yield* server.exitCode;
      assert.isFalse(isProcessAlive(pid));
      // A clean stop withdraws the record.
      assert.isFalse(yield* fs.exists(record));
    }).pipe(Effect.provide(NetService.layer), TestClock.withLive),
  );

  it.effect("starts only in a data folder nothing has used", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo, enter } = yield* makeFixture;
      yield* enter(repo);
      // Even for the same repository: `t3 project` can add others while the server is stopped.
      assert.include((yield* Effect.flip(enter(repo))).message, "--base-dir");

      for (const [index, left] of [
        "userdata/statev2.sqlite",
        "userdata/state.sqlite",
        "userdata/.v2-import-41-a1B2c3/state.sqlite",
        "userdata/untrusted/git-empty-config",
        "worktrees/repo/branch/file",
      ].entries()) {
        const file = path.join(root, `used-${index}`, left);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
        assert.include(
          (yield* Effect.flip(enter(repo, `used-${index}`))).message,
          "--base-dir",
          left,
        );
      }
    }),
  );
});
