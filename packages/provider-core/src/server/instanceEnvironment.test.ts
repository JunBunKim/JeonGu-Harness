import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

// Effect's spawner extends the real process.env, so these cases set it and return what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([{ value: "~/.account", tail: ".account" }])(
    "expands configured provider homes set to $value",
    ({ value, tail }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const baseEnv = {
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        };
        const environment = yield* mergeProviderInstanceEnvironment(
          [
            { name: "CODEX_HOME", value, sensitive: false },
            { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
            { name: "GROK_HOME", value, sensitive: false },
            { name: "CUSTOM_VALUE", value, sensitive: false },
          ],
          baseEnv,
        );

        expect(environment).toEqual({
          CODEX_HOME: path.join("/home/ada", tail),
          CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
          GROK_HOME: path.join("/home/ada", tail),
          CUSTOM_VALUE: value,
        });
        expect(baseEnv).toEqual({
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        });
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "overrides inherited environment values, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  const appDir = "/tmp/.mount_T3-CodXXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
  ])(
    "drops the AppImage runtime from the inherited environment $label",
    ({ environment, libraryPath, keptLibraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          PATH: ":/usr/bin",
          LD_LIBRARY_PATH: keptLibraryPath,
          XDG_DATA_DIRS: "/usr/share",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.live("keeps the AppImage runtime out of a spawn that extends the server's environment", () =>
    Effect.gen(function* () {
      const runtime = {
        APPIMAGE: "/home/ada/T3-Code.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/T3-Code.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)))`,
          ],
          { env: yield* mergeProviderInstanceEnvironment(undefined), extendEnv: true },
        ),
      );

      expect(JSON.parse(seen)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Https_Proxy", value: "http://gateway", sensitive: false }],
          { HTTPS_PROXY: "http://mine", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ CODEX_HOME: path.join("/home/ada", "corp") });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({ HTTPS_PROXY: "http://gateway", PATH: "/bin" });
      expect(yield* merge("linux")).toEqual({
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        PATH: "/bin",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "strips inherited SSH_AUTH_SOCK and GITHUB_TOKEN while keeping explicit overrides",
    () =>
      Effect.gen(function* () {
        const base = {
          PATH: "/bin",
          SSH_AUTH_SOCK: "/tmp/host-agent.sock",
          GITHUB_TOKEN: "ghp_host",
          ssh_auth_sock: "/tmp/lower-agent.sock",
          GitHub_Token: "ghp_mixed",
        };
        const posixDefault = yield* mergeProviderInstanceEnvironment(undefined, base).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(posixDefault).toEqual({
          PATH: "/bin",
          ssh_auth_sock: "/tmp/lower-agent.sock",
          GitHub_Token: "ghp_mixed",
        });
        expect("SSH_AUTH_SOCK" in posixDefault && posixDefault.SSH_AUTH_SOCK === undefined).toBe(
          true,
        );
        expect("GITHUB_TOKEN" in posixDefault && posixDefault.GITHUB_TOKEN === undefined).toBe(
          true,
        );

        const winDefault = yield* mergeProviderInstanceEnvironment(undefined, base).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        expect(winDefault).toEqual({ PATH: "/bin" });
        for (const key of ["SSH_AUTH_SOCK", "GITHUB_TOKEN", "ssh_auth_sock", "GitHub_Token"]) {
          expect(key in winDefault && winDefault[key] === undefined).toBe(true);
        }

        const explicitOverride = yield* mergeProviderInstanceEnvironment(
          [
            { name: "GitHub_Token", value: "ghp_explicit", sensitive: true },
            {
              name: "SSH_AUTH_SOCK",
              value: {
                provider: SecretProviderId.make("personal"),
                reference: "op://Private/SSH/sock",
              },
              sensitive: true,
            },
          ],
          base,
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        expect(explicitOverride).toEqual({ PATH: "/bin", GITHUB_TOKEN: "ghp_explicit" });
        expect(
          "SSH_AUTH_SOCK" in explicitOverride && explicitOverride.SSH_AUTH_SOCK === undefined,
        ).toBe(true);
      }),
  );

  it.live(
    "keeps inherited SSH_AUTH_SOCK and GITHUB_TOKEN out of an extendEnv spawn unless configured",
    () =>
      Effect.gen(function* () {
        const hostSecrets = {
          SSH_AUTH_SOCK: "/tmp/host-agent.sock",
          GITHUB_TOKEN: "ghp_host_secret",
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => replaceServerEnv(hostSecrets)),
          (previous) => Effect.sync(() => replaceServerEnv(previous)),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const readChild = (env: NodeJS.ProcessEnv) =>
          spawner.string(
            ChildProcess.make(
              process.execPath,
              [
                "-e",
                `process.stdout.write(JSON.stringify({ ssh: process.env.SSH_AUTH_SOCK ?? null, gh: process.env.GITHUB_TOKEN ?? null }))`,
              ],
              { env, extendEnv: true },
            ),
          );

        const stripped = yield* readChild(yield* mergeProviderInstanceEnvironment(undefined));
        expect(JSON.parse(stripped)).toEqual({ ssh: null, gh: null });

        const overridden = yield* readChild(
          yield* mergeProviderInstanceEnvironment([
            { name: "GITHUB_TOKEN", value: "ghp_explicit_override", sensitive: true },
          ]),
        );
        expect(JSON.parse(overridden)).toEqual({ ssh: null, gh: "ghp_explicit_override" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "appends them after the user's entries",
      path: "/usr/bin",
      expected: "/usr/bin:/home/ada/.local/bin",
    },
    {
      label: "keeps an entry the user already has",
      path: "/home/ada/.local/bin/:/usr/bin",
      expected: "/home/ada/.local/bin/:/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: ":/home/ada/.local/bin" },
    {
      label: "follows the instance's HOME, where its installer writes",
      path: "/usr/bin",
      home: "/srv/work",
      expected: "/usr/bin:/srv/work/.local/bin",
    },
  ])("puts vendor CLI install folders on PATH: $label", ({ path, home, expected }) =>
    Effect.gen(function* () {
      const env = home === undefined ? { PATH: path } : { PATH: path, HOME: home };
      expect((yield* withVendorCliInstallPath(env)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("puts each Windows vendor CLI install folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          Path: "C:\\Windows;c:\\users\\ada\\.local\\bin",
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
        }),
      ).toEqual({
        Path: "C:\\Windows;c:\\users\\ada\\.local\\bin;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin",
        USERPROFILE: "C:\\Users\\ada",
        LOCALAPPDATA: "D:\\Local",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});
