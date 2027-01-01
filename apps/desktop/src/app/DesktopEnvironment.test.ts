import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.jeongu/dev");
      assert.equal(production.stateDir, "/Users/alice/.jeongu/userdata");
    }),
  );

  it.effect(
    "resolves JeonGu branding, AUMID, isolated home, and distinct Windows control pipe",
    () =>
      Effect.gen(function* () {
        const production = yield* makeEnvironment(
          { platform: "win32", homeDirectory: "C:\\Users\\alice" },
          { T3CODE_HOME: "C:\\Users\\alice\\.t3" },
        );
        const development = yield* makeEnvironment(
          { platform: "win32", homeDirectory: "C:\\Users\\alice" },
          { VITE_DEV_SERVER_URL: "http://localhost:5173", T3CODE_HOME: "C:\\Users\\alice\\.t3" },
        );
        const custom = yield* makeEnvironment(
          { platform: "win32", homeDirectory: "C:\\Users\\alice" },
          { T3CODE_HOME: "C:\\Users\\alice\\.t3", JEONGU_HOME: "D:\\jeongu-home" },
        );

        assert.equal(production.branding.baseName, "JeonGu");
        assert.equal(production.appUserModelId, "com.junbunkim.jeongu");
        assert.equal(development.appUserModelId, "com.junbunkim.jeongu.dev");
        assert.equal(production.baseDir, "C:\\Users\\alice/.jeongu");
        assert.equal(custom.baseDir, "D:\\jeongu-home");
        assert.equal(custom.stateDir, "D:\\jeongu-home/userdata");

        const jeonguPipe = resolveDesktopAppControlAddress({
          stateDir: production.stateDir,
          platform: "win32",
          tempDir: "C:\\Temp",
          userId: undefined,
          joinPath: (...segments) => segments.join("\\"),
        });
        const t3Pipe = resolveDesktopAppControlAddress({
          stateDir: "C:\\Users\\alice/.t3/userdata",
          platform: "win32",
          tempDir: "C:\\Temp",
          userId: undefined,
          joinPath: (...segments) => segments.join("\\"),
        });
        assert.notEqual(jeonguPipe.address, t3Pipe.address);
      }),
  );

  it.effect("disables auto-updates by default unless explicitly opted back in", () =>
    Effect.gen(function* () {
      const defaultConfig = yield* DesktopConfig.DesktopConfig.pipe(
        Effect.provide(DesktopConfig.layerTest({})),
      );
      const optedIn = yield* DesktopConfig.DesktopConfig.pipe(
        Effect.provide(DesktopConfig.layerTest({ T3CODE_DISABLE_AUTO_UPDATE: "false" })),
      );

      assert.isTrue(defaultConfig.disableAutoUpdate);
      assert.isFalse(optedIn.disableAutoUpdate);
    }),
  );

  // regression: #67749
  it.effect("expands a home-relative JEONGU_HOME the way the server does", () =>
    Effect.gen(function* () {
      const nested = yield* makeEnvironment({}, { JEONGU_HOME: "~/t3-data" });
      const bare = yield* makeEnvironment({}, { JEONGU_HOME: "~" });

      assert.equal(nested.stateDir, "/Users/alice/t3-data/userdata");
      assert.equal(bare.stateDir, "/Users/alice/userdata");
      // The AppImage link handler starts the app with this one.
      assert.deepEqual(nested.configuredT3Home, Option.some("/Users/alice/t3-data"));
    }),
  );

  it.effect("ignores a relative XDG_CONFIG_HOME", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        { platform: "linux", homeDirectory: "/home/alice" },
        { XDG_CONFIG_HOME: "config" },
      );

      assert.equal(environment.appDataDirectory, "/home/alice/.config");
    }),
  );

  it.effect("opens the folder picker in a folder whose name ends in a space", () =>
    Effect.gen(function* () {
      const { resolvePickFolderDefaultPath } = yield* makeEnvironment();

      for (const [initialPath, expected] of [
        ["/Users/alice/project ", Option.some("/Users/alice/project ")],
        ["~/project ", Option.some("/Users/alice/project ")],
        ["   ", Option.none()],
      ] as const) {
        assert.deepEqual(resolvePickFolderDefaultPath({ initialPath }), expected);
      }
    }),
  );
});
