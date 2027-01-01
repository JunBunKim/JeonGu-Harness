import { describe, expect, it } from "vite-plus/test";

import { JEONGU_BRAND, scrubInheritedT3Env } from "./jeonguBrand.ts";

describe("jeonguBrand", () => {
  it("exposes standalone side-by-side JeonGu identity constants", () => {
    expect(JEONGU_BRAND).toEqual({
      appId: "com.junbunkim.jeongu",
      devAppId: "com.junbunkim.jeongu.dev",
      baseName: "JeonGu",
      productName: "JeonGu",
      packageName: "jeongu",
      artifactPrefix: "JeonGu",
      userDataDir: "jeongu",
      devUserDataDir: "jeongu-dev",
      baseDirName: ".jeongu",
      homeEnvVar: "JEONGU_HOME",
      cliName: "jeongu",
      disableAutoUpdateByDefault: true,
      skipFirstLaunchCliPathInstall: true,
      offersWrapped: false,
    });
  });

  it("scrubs inherited parent T3 session and home vars while preserving JEONGU_HOME and other vars", () => {
    const env: Record<string, string | undefined> = {
      T3CODE_HOME: "C:\\Users\\alice\\.t3",
      T3CODE_THREAD_ID: "thread-123",
      T3CODE_CLI_PATH: "C:\\Users\\alice\\.t3\\bin\\t3.cmd",
      T3CODE_DESKTOP_HOST_SCOPE: "scope-abc",
      JEONGU_HOME: "C:\\Users\\alice\\.jeongu-custom",
      T3CODE_PORT: "4123",
      PATH: "C:\\Windows\\System32",
    };

    scrubInheritedT3Env(env);

    expect(env.T3CODE_HOME).toBeUndefined();
    expect(env.T3CODE_THREAD_ID).toBeUndefined();
    expect(env.T3CODE_CLI_PATH).toBeUndefined();
    expect(env.T3CODE_DESKTOP_HOST_SCOPE).toBeUndefined();
    expect(env.JEONGU_HOME).toBe("C:\\Users\\alice\\.jeongu-custom");
    expect(env.T3CODE_PORT).toBe("4123");
    expect(env.PATH).toBe("C:\\Windows\\System32");
  });

  it("scrubs inherited T3 vars case-insensitively on plain env objects", () => {
    const env: Record<string, string | undefined> = {
      t3code_home: "/home/alice/.t3",
      T3code_Thread_Id: "thread-456",
      JEONGU_HOME: "/home/alice/.jeongu",
    };

    scrubInheritedT3Env(env);

    expect(Object.keys(env)).toEqual(["JEONGU_HOME"]);
  });
});
