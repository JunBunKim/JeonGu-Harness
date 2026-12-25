import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";
import { hostShellWord } from "./invocation.ts";
import { serviceCommand, upsertServiceEnv } from "./service.ts";
import {
  connectCommand,
  connectEnabled,
  planRoutes,
  statusCommand,
  upCommand,
  UpConnectHooks,
} from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from T3 Connect and asks",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: true, lan: false }, ask: ["connect", "lan"] },
  },
  {
    label: "a build without T3 Connect never offers it",
    setup: { installed: false, connect: null, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: false }, ask: ["lan"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, lan: true },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: true }, ask: ["connect", "lan"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: Option.some(true) },
    expected: { routes: { connect: false, lan: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, lan: true },
    flags: { connect: none, lan: Option.some(false) },
    expected: { routes: { connect: true, lan: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
] as const)("T3 Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("t3 up", (it) => {
  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `--base-dir <baseDir>` quoted for the host's shell. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "the local network opens",
      prints: ["Run `t3 pair --base-dir <baseDir>`."],
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the local network closes",
      installed: true,
      env: "T3CODE_LAN=true\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "preserves multiline values under keys with punctuation",
      installed: false,
      env: 'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\n',
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter:
        'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\nT3CODE_LAN=true\n',
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `t3 up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      const bootService = BootService.BootService.of({
        status: Effect.succeed(status),
        withStopped: (operation) => operation,
        requireRuntimeSource: Effect.void,
        restart: Effect.sync(() => restarts++).pipe(
          Effect.andThen(
            input.restartFails === true
              ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
              : Effect.succeed("restarted" as const),
          ),
        ),
        install: () =>
          status.otherBaseDir !== undefined
            ? Effect.fail(
                new BootService.BootServiceOtherBaseDirError({
                  installedBaseDir: status.otherBaseDir,
                  baseDir,
                }),
              )
            : input.installFails === true
              ? Effect.fail(
                  new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                )
              : Effect.sync(() => {
                  installs++;
                  return {
                    program: ["t3"],
                    baseDir,
                    unitPath: status.unitPath,
                    logPath: status.logPath,
                  };
                }),
        uninstall: Effect.succeed(false),
      });

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(BootService.BootService, bootService),
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
          exit,
          lines: lines.map(String),
        })),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      const platform = yield* HostProcess.Platform;
      const flag = platform === "win32" ? '"--base-dir"' : "--base-dir";
      const baseDirArgs = `${flag} ${hostShellWord(platform, baseDir)}`;
      for (const line of input.prints ?? []) {
        // A function, so a `$` in the path is not read as a replacement pattern.
        const expected = line.replace("--base-dir <baseDir>", () => baseDirArgs);
        expect(lines.join("\n")).toContain(expected);
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );

  const older = { installed: true, current: false, installedVersion: "0.0.1" };

  it.effect.each<{
    readonly args: string;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly terminal?: boolean;
    readonly env?: Readonly<Record<string, string>>;
    readonly runtimeOnDisk?: boolean;
    /** What the run did, in order. Nothing means it must refuse. */
    readonly events?: ReadonlyArray<string>;
    readonly lanAfter?: boolean;
  }>([
    { args: "up", terminal: true },
    { args: "up --connect" },
    { args: "up --no-lan", status: older },
    { args: "connect" },
    { args: "connect --for me@example.com" },
    { args: "service install" },
    { args: "service update", status: older },
    { args: "up --no-connect --no-lan", events: ["done"], lanAfter: false },
    { args: "up --lan", runtimeOnDisk: true, events: ["install", "done"] },
    {
      args: "up --connect",
      env: { T3CODE_RELEASE_BASE_URL: "https://releases.example" },
      events: ["link", "install", "done"],
    },
  ])("downloads only from a mirror, and refuses before changing anything: $args", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-mirror-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=true\n");
      const runtime = pinnedRuntimePaths(path, baseDir, packageJson.version, "win32");
      if (input.runtimeOnDisk === true) {
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "");
        yield* fs.writeFileString(runtime.sentinelPath, packageJson.version);
      }
      const events: string[] = [];
      const record = (event: string) => Effect.sync(() => void events.push(event));
      const session = {
        USERPROFILE: baseDir,
        LOCALAPPDATA: baseDir,
        USERDOMAIN: "PC",
        USERNAME: "theo",
      };
      const config = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { ...session, ...input.env } }),
      );
      const service = yield* BootService.make({
        baseDir,
        logsDir: `${baseDir}/userdata/logs`,
        cliVersion: packageJson.version,
      }).pipe(
        Effect.provide(Layer.merge(config, ProcessRunner.layer)),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      if (input.terminal === true) yield* asTerminal;

      const root = Command.make("t3").pipe(
        Command.withSubcommands([upCommand, connectCommand, serviceCommand]),
      );
      const result = yield* Command.runWith(root, { version: packageJson.version })([
        ...input.args.split(" "),
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(record("done")),
        Effect.provideService(BootService.BootService, {
          ...service,
          status: Effect.map(service.status, (status) => ({ ...status, ...input.status })),
          restart: record("restart").pipe(Effect.as("restarted" as const)),
          // Fails so that no run waits for a started service.
          install: () =>
            Effect.andThen(
              record("install"),
              Effect.fail(
                new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
              ),
            ),
        }),
        Effect.provideService(UpConnectHooks, {
          hasCloudPublicConfig: true,
          linkEnvironmentForConnect: () => record("link").pipe(Effect.as({ identity: null })),
          disconnectCloud: () => record("unlink").pipe(Effect.as({ status: "succeeded" as const })),
        }),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(Terminal.Terminal, {
          ...answering("enter"),
          readInput: Effect.andThen(record("prompt"), answering("enter").readInput),
        }),
        Effect.provide(Layer.merge(config, Layer.fresh(TestConsole.layer))),
        Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
      );

      expect(events).toEqual(input.events ?? []);
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(
        `T3CODE_LAN=${input.lanAfter ?? true}\n`,
      );
      if (input.events === undefined) {
        expect(result).toContain("the public download is original T3 Code");
        expect(result.includes("`up --no-connect --no-lan`")).toBe(input.args === "up");
      }
    }),
  );
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = ["# my settings", "T3CODE_PORT=4000", "export T3CODE_LAN=0", "T3CODE_LAN=1", ""];
  expect(upsertServiceEnv(before.join("\n"), { T3CODE_LAN: "true", T3CODE_HOST: undefined })).toBe(
    ["# my settings", "T3CODE_PORT=4000", "T3CODE_LAN=true", ""].join("\n"),
  );
  expect(upsertServiceEnv("", { T3CODE_LAN: "false" })).toBe("T3CODE_LAN=false\n");
  expect(
    upsertServiceEnv('T3CODE_LAN="a\nb"\nCUSTOM="x\nT3CODE_LAN=y"\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM="x\nT3CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('T3CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}T3CODE_LAN=true\n`, { T3CODE_LAN: "false" })).toBe(
    `${long}T3CODE_LAN=false\n`,
  );
});
