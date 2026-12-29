import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";

import * as ServerConfig from "../config.ts";
import { fixPath, PosixShellProbe, refreshWindowsPath } from "../os-jank.ts";
import { assertNoAmbientCredentials, enterUntrustedMode } from "./untrustedMode.ts";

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
    };
    const enter = (rawRepoPath: string, home = "home") =>
      Effect.gen(function* () {
        return yield* enterUntrustedMode(yield* ServerConfig.ServerConfig, rawRepoPath);
      }).pipe(
        Effect.provide(ServerConfig.layerTest(root, path.join(root, home))),
        Effect.provideService(HostProcess.Environment, environment),
      );
    return { fs, path, root, repo, tools, environment, enter };
  });

  it.effect("hardens the whole process, and nothing puts the raw PATH back", () =>
    Effect.gen(function* () {
      const { repo, tools, environment, enter } = yield* makeFixture;
      const config = yield* enter(repo);
      assert.equal(config.untrustedRepoPath, repo);

      const names = Object.keys(environment);
      assert.deepEqual(
        names.filter((name) => name.toUpperCase() === "PATH"),
        ["PATH"],
      );
      assert.notInclude(environment.PATH, tools);
      assert.isFalse(names.includes("GIT_DIR") || names.includes("git_ssh_command"));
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
    }),
  );

  it.effect("keeps a data folder to one repository", () =>
    Effect.gen(function* () {
      const { fs, path, root, repo, enter } = yield* makeFixture;
      const other = path.join(root, "other");
      yield* fs.makeDirectory(other);
      yield* enter(repo);
      yield* enter(repo);
      assert.include((yield* Effect.flip(enter(other))).message, "--base-dir");

      const everyday = path.join(root, "everyday", "userdata");
      yield* fs.makeDirectory(everyday, { recursive: true });
      yield* fs.writeFileString(path.join(everyday, "statev2.sqlite"), "");
      assert.include((yield* Effect.flip(enter(repo, "everyday"))).message, "--base-dir");
    }),
  );
});
