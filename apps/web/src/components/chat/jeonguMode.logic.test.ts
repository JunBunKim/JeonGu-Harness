import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import {
  activeJeonGuModeStop,
  clampInteractionModeForProvider,
  DEFAULT_JEONGU_COMPOSER_MODE,
  interrogateDisabledReasonForProvider,
  isInterrogateSupportedForProvider,
  isJeonGuDirectPinned,
  isJeonGuOneShotActive,
  jeonGuComposerSurfaceTintClass,
  resolveJeonGuComposerMode,
  selectJeonGuModeStop,
  toggleJeonGuDirectPin,
  UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON,
} from "./jeonguMode.logic";

const driver = (name: string) => ProviderDriverKind.make(name);

describe("jeonguMode.logic", () => {
  it("defaults new threads to Guarded, defaults Direct to 1 turn, and pins/unpins sticky Direct", () => {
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
      isJeonGuDirectPinned(def),
      toggleJeonGuDirectPin(def),
      jeonGuComposerSurfaceTintClass(def),
    ]).toEqual([DEFAULT_JEONGU_COMPOSER_MODE, "guarded", false, false, def, undefined]);

    const inter = selectJeonGuModeStop(def, "interrogate", claude);
    expect([
      inter,
      activeJeonGuModeStop(inter),
      isJeonGuDirectPinned(inter),
      toggleJeonGuDirectPin(inter),
      jeonGuComposerSurfaceTintClass(inter)?.includes("amber"),
    ]).toEqual([
      { interactionMode: "plan", stickyGovernance: "guarded", oneShotGovernance: null },
      "interrogate",
      false,
      inter,
      true,
    ]);

    const directOnce = selectJeonGuModeStop(inter, "direct", claude);
    expect([
      directOnce,
      activeJeonGuModeStop(directOnce),
      isJeonGuOneShotActive(directOnce),
      isJeonGuDirectPinned(directOnce),
      jeonGuComposerSurfaceTintClass(directOnce),
    ]).toEqual([
      { interactionMode: "default", stickyGovernance: "guarded", oneShotGovernance: "direct" },
      "direct",
      true,
      false,
      undefined,
    ]);

    const directPinned = toggleJeonGuDirectPin(directOnce);
    expect([
      directPinned,
      activeJeonGuModeStop(directPinned),
      isJeonGuOneShotActive(directPinned),
      isJeonGuDirectPinned(directPinned),
      jeonGuComposerSurfaceTintClass(directPinned)?.includes("rose"),
    ]).toEqual([
      { interactionMode: "default", stickyGovernance: "direct", oneShotGovernance: null },
      "direct",
      false,
      true,
      true,
    ]);

    expect(selectJeonGuModeStop(directPinned, "direct", claude)).toEqual(directPinned);
    expect(toggleJeonGuDirectPin(directPinned)).toEqual(directOnce);
    expect(selectJeonGuModeStop(directPinned, "guarded", claude)).toEqual(
      DEFAULT_JEONGU_COMPOSER_MODE,
    );
    expect(selectJeonGuModeStop(directPinned, "interrogate", claude)).toEqual(inter);
  });

  it("allows Interrogate on Claude, Codex and Antigravity and clamps unverified drivers", () => {
    expect([
      isInterrogateSupportedForProvider(driver("claudeAgent")),
      isInterrogateSupportedForProvider(driver("antigravity")),
      isInterrogateSupportedForProvider(driver("codex")),
      isInterrogateSupportedForProvider(driver("cursor")),
      isInterrogateSupportedForProvider(driver("opencode")),
      isInterrogateSupportedForProvider(driver("pi")),
      isInterrogateSupportedForProvider(driver("muse")),
    ]).toEqual([true, true, true, false, false, false, false]);
    expect([
      interrogateDisabledReasonForProvider(driver("claudeAgent")),
      interrogateDisabledReasonForProvider(driver("codex")),
      interrogateDisabledReasonForProvider(driver("pi")),
    ]).toEqual([null, null, UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON]);
    expect(
      selectJeonGuModeStop(DEFAULT_JEONGU_COMPOSER_MODE, "interrogate", driver("codex")),
    ).toEqual({ ...DEFAULT_JEONGU_COMPOSER_MODE, interactionMode: "plan" });
    expect(clampInteractionModeForProvider("plan", driver("pi"))).toBe("default");
    const restored = resolveJeonGuComposerMode({
      interactionMode: "plan",
      serverState: {
        threadId: ThreadId.make("codex-thread"),
        stickyGovernance: "guarded",
        oneShotGovernance: "direct",
        interrogate: true,
      },
      localOverride: null,
      provider: driver("codex"),
    });
    expect([restored, activeJeonGuModeStop(restored)]).toEqual([
      { interactionMode: "plan", stickyGovernance: "guarded", oneShotGovernance: null },
      "interrogate",
    ]);
  });
});
