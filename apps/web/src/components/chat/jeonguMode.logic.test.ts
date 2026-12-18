import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  activeJeonGuModeStop,
  clampInteractionModeForProvider,
  CODEX_INTERROGATE_DISABLED_REASON,
  DEFAULT_JEONGU_COMPOSER_MODE,
  interrogateDisabledReasonForProvider,
  isInterrogateSupportedForProvider,
  isJeonGuOneShotActive,
  isJeonGuOneShotDisabled,
  jeonGuComposerSurfaceTintClass,
  resolveJeonGuComposerMode,
  selectJeonGuModeStop,
  toggleJeonGuOneShot,
  UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON,
} from "./jeonguMode.logic";

const driver = (name: string) => ProviderDriverKind.make(name);

describe("jeonguMode.logic", () => {
  it("defaults new threads to Guarded and handles Interrogate/Direct/1× transitions", () => {
    const claude = driver("claudeAgent");
    const def = resolveJeonGuComposerMode({
      interactionMode: "default",
      serverState: null,
      localOverride: null,
      provider: claude,
    });
    expect([
      def,
      activeJeonGuModeStop(def),
      isJeonGuOneShotActive(def),
      jeonGuComposerSurfaceTintClass(def),
    ]).toEqual([DEFAULT_JEONGU_COMPOSER_MODE, "guarded", false, undefined]);
    const inter = selectJeonGuModeStop(def, "interrogate", claude);
    expect([
      inter,
      isJeonGuOneShotDisabled(inter),
      toggleJeonGuOneShot(inter),
      jeonGuComposerSurfaceTintClass(inter)?.includes("amber"),
    ]).toEqual([
      { interactionMode: "plan", stickyGovernance: "guarded", oneShotGovernance: null },
      true,
      inter,
      true,
    ]);
    const direct = selectJeonGuModeStop(inter, "direct", claude);
    expect([
      direct,
      isJeonGuOneShotDisabled(direct),
      toggleJeonGuOneShot(direct),
      jeonGuComposerSurfaceTintClass(direct)?.includes("rose"),
    ]).toEqual([
      { interactionMode: "default", stickyGovernance: "direct", oneShotGovernance: null },
      true,
      direct,
      true,
    ]);
    const oneShot = toggleJeonGuOneShot(def);
    expect([
      oneShot,
      activeJeonGuModeStop(oneShot),
      isJeonGuOneShotActive(oneShot),
      isJeonGuOneShotDisabled(oneShot),
      jeonGuComposerSurfaceTintClass(oneShot),
    ]).toEqual([
      { interactionMode: "default", stickyGovernance: "guarded", oneShotGovernance: "direct" },
      "direct",
      true,
      false,
      undefined,
    ]);
    expect(toggleJeonGuOneShot(oneShot)).toEqual(DEFAULT_JEONGU_COMPOSER_MODE);
  });

  it("allows Interrogate only on verified providers (Claude, Antigravity) and clamps Codex + unverified drivers", () => {
    expect([
      isInterrogateSupportedForProvider(driver("claudeAgent")),
      isInterrogateSupportedForProvider(driver("antigravity")),
      isInterrogateSupportedForProvider(driver("codex")),
      isInterrogateSupportedForProvider(driver("cursor")),
      isInterrogateSupportedForProvider(driver("opencode")),
      isInterrogateSupportedForProvider(driver("pi")),
      isInterrogateSupportedForProvider(driver("muse")),
    ]).toEqual([true, true, false, false, false, false, false]);
    expect([
      interrogateDisabledReasonForProvider(driver("claudeAgent")),
      interrogateDisabledReasonForProvider(driver("codex")),
      interrogateDisabledReasonForProvider(driver("pi")),
    ]).toEqual([
      null,
      CODEX_INTERROGATE_DISABLED_REASON,
      UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON,
    ]);
    expect(
      selectJeonGuModeStop(DEFAULT_JEONGU_COMPOSER_MODE, "interrogate", driver("codex")),
    ).toEqual(DEFAULT_JEONGU_COMPOSER_MODE);
    expect(clampInteractionModeForProvider("plan", driver("pi"))).toBe("default");
    const clamped = resolveJeonGuComposerMode({
      interactionMode: "plan",
      serverState: {
        threadId: ThreadId.make("codex-thread"),
        stickyGovernance: "guarded",
        oneShotGovernance: null,
        interrogate: true,
      },
      localOverride: null,
      provider: driver("codex"),
    });
    expect([clamped.interactionMode, activeJeonGuModeStop(clamped)]).toEqual([
      "default",
      "guarded",
    ]);
  });
});
