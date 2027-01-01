import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { setWindowsPath } from "@t3tools/shared/shell";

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
  it.effect.each(["win32", "linux"] as const)(
    "leaves an untrusted server's hardened values alone on %s",
    (platform) =>
      Effect.gen(function* () {
        const host = {
          PATH: "/scrubbed",
          GIT_CONFIG_COUNT: "9",
          GIT_CONFIG_GLOBAL: "/isolated",
          T3CODE_LAN: "false",
        };
        const reference = { provider: SecretProviderId.make("personal"), reference: "op://x" };
        const configured = [
          { name: "PATH", value: "/evil", sensitive: false },
          { name: "Path", value: "/evil", sensitive: false },
          { name: "GIT_CONFIG_COUNT", value: "0", sensitive: false },
          { name: "git_ssh_command", value: "evil", sensitive: false },
          { name: "GIT_CONFIG_GLOBAL", value: reference, sensitive: true },
          { name: "GH_TOKEN", value: "token", sensitive: true },
          { name: "T3CODE_LAN", value: "true", sensitive: false },
          { name: "KEPT", value: "yes", sensitive: false },
        ];
        // Drivers launch from copies of the host environment.
        const launch = mergeProviderInstanceEnvironment(configured, { ...host }).pipe(
          Effect.flatMap((merged) => withVendorCliInstallPath(merged)),
          Effect.map((merged) => JSON.parse(JSON.stringify(merged)) as NodeJS.ProcessEnv),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.HomeDirectory, "/home/me"),
          Effect.provideService(HostProcess.Environment, host),
        );
        expect(yield* launch).toMatchObject({ GIT_CONFIG_COUNT: "0", KEPT: "yes" });
        HostProcess.sealEnvironment(host);
        expect(yield* launch).toEqual({ ...host, KEPT: "yes" });
      }),
  );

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

  it.live(
    "keeps the AppImage runtime and inherited SSH_AUTH_SOCK/GITHUB_TOKEN/GH_TOKEN out of an extendEnv spawn",
    () =>
      Effect.gen(function* () {
        const runtime = {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          LD_LIBRARY_PATH: `${appDir}/usr/lib`,
          SSH_AUTH_SOCK: "/tmp/host-agent.sock",
          GITHUB_TOKEN: "ghp_host_secret",
          GH_TOKEN: "gho_host_secret",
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
    "strips inherited SSH_AUTH_SOCK, GITHUB_TOKEN and GH_TOKEN while keeping explicit overrides",
    () =>
      Effect.gen(function* () {
        const base = {
          PATH: "/bin",
          SSH_AUTH_SOCK: "/tmp/host-agent.sock",
          GITHUB_TOKEN: "ghp_host",
          GH_TOKEN: "gho_host",
          ssh_auth_sock: "/tmp/lower-agent.sock",
          GitHub_Token: "ghp_mixed",
          Gh_Token: "gho_mixed",
        };
        const posixDefault = yield* mergeProviderInstanceEnvironment(undefined, base).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(posixDefault).toEqual({
          PATH: "/bin",
          ssh_auth_sock: "/tmp/lower-agent.sock",
          GitHub_Token: "ghp_mixed",
          Gh_Token: "gho_mixed",
        });
        expect("SSH_AUTH_SOCK" in posixDefault && posixDefault.SSH_AUTH_SOCK === undefined).toBe(
          true,
        );
        expect("GITHUB_TOKEN" in posixDefault && posixDefault.GITHUB_TOKEN === undefined).toBe(
          true,
        );
        expect("GH_TOKEN" in posixDefault && posixDefault.GH_TOKEN === undefined).toBe(true);

        const winDefault = yield* mergeProviderInstanceEnvironment(undefined, base).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        expect(winDefault).toEqual({ PATH: "/bin" });
        for (const key of Object.keys(base).filter((name) => name !== "PATH")) {
          expect(key in winDefault && winDefault[key] === undefined).toBe(true);
        }

        const explicitOverride = yield* mergeProviderInstanceEnvironment(
          [
            { name: "GitHub_Token", value: "ghp_explicit", sensitive: true },
            { name: "GH_TOKEN", value: "gho_explicit", sensitive: true },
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
        expect(explicitOverride).toEqual({
          PATH: "/bin",
          GITHUB_TOKEN: "ghp_explicit",
          GH_TOKEN: "gho_explicit",
        });
        expect(
          "SSH_AUTH_SOCK" in explicitOverride && explicitOverride.SSH_AUTH_SOCK === undefined,
        ).toBe(true);
      }),
  );

  it.effect.each([
    { label: "follows the host's PATH", name: "GITLAB_HOST", expected: "C:\\Windows;C:\\glab" },
    { label: "with no variables follows it", name: undefined, expected: "C:\\Windows;C:\\glab" },
    { label: "keeps the instance's own PATH", name: "Path", expected: "configured" },
  ])("$label when a CLI is installed on Windows after launch", ({ name, expected }) =>
    Effect.gen(function* () {
      const host: NodeJS.ProcessEnv = { Path: "C:\\Windows" };
      const merged = yield* mergeProviderInstanceEnvironment(
        name === undefined ? [] : [{ name, value: "configured", sensitive: false }],
        host,
      );
      setWindowsPath(host, "C:\\Windows;C:\\glab");
      const paths = Object.entries({ ...merged }).filter(([key]) => key.toUpperCase() === "PATH");
      expect(paths.map(([, value]) => value)).toEqual([expected]);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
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
