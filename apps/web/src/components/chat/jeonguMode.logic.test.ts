import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  activeJeonGuModeStop,
  DEFAULT_JEONGU_COMPOSER_MODE,
  isInterrogateSupportedForProvider,
  isJeonGuOneShotActive,
  jeonGuComposerSurfaceTintClass,
  resolveJeonGuComposerMode,
  selectJeonGuModeStop,
  toggleJeonGuOneShot,
} from "./jeonguMode.logic";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");

describe("jeonguMode.logic", () => {
  it("defaults new threads to Guarded and handles Interrogate/Direct/1× transitions", () => {
    const def = resolveJeonGuComposerMode({
      interactionMode: "default",
      serverState: null,
      localOverride: null,
      provider: CLAUDE,
    });
    expect([
      def,
      activeJeonGuModeStop(def),
      isJeonGuOneShotActive(def),
      jeonGuComposerSurfaceTintClass(def),
    ]).toEqual([DEFAULT_JEONGU_COMPOSER_MODE, "guarded", false, undefined]);
    const inter = selectJeonGuModeStop(def, "interrogate", CLAUDE);
    expect([
      inter,
      toggleJeonGuOneShot(inter),
      jeonGuComposerSurfaceTintClass(inter)?.includes("amber"),
    ]).toEqual([
      { interactionMode: "plan", stickyGovernance: "guarded", oneShotGovernance: null },
      inter,
      true,
    ]);
    const direct = selectJeonGuModeStop(inter, "direct", CLAUDE);
    expect([direct, jeonGuComposerSurfaceTintClass(direct)?.includes("rose")]).toEqual([
      { interactionMode: "default", stickyGovernance: "direct", oneShotGovernance: null },
      true,
    ]);
    const oneShot = toggleJeonGuOneShot(def);
    expect([
      oneShot,
      activeJeonGuModeStop(oneShot),
      isJeonGuOneShotActive(oneShot),
      jeonGuComposerSurfaceTintClass(oneShot),
    ]).toEqual([
      { interactionMode: "default", stickyGovernance: "guarded", oneShotGovernance: "direct" },
      "direct",
      true,
      undefined,
    ]);
    expect(toggleJeonGuOneShot(oneShot)).toEqual(DEFAULT_JEONGU_COMPOSER_MODE);
  });

  it("disables and clamps Interrogate on Codex threads", () => {
    expect([
      isInterrogateSupportedForProvider(CODEX),
      isInterrogateSupportedForProvider(CLAUDE),
      isInterrogateSupportedForProvider(ANTIGRAVITY),
    ]).toEqual([false, true, true]);
    expect(selectJeonGuModeStop(DEFAULT_JEONGU_COMPOSER_MODE, "interrogate", CODEX)).toEqual(
      DEFAULT_JEONGU_COMPOSER_MODE,
    );
    const clamped = resolveJeonGuComposerMode({
      interactionMode: "plan",
      serverState: {
        threadId: ThreadId.make("codex-thread"),
        stickyGovernance: "guarded",
        oneShotGovernance: null,
        interrogate: true,
      },
      localOverride: null,
      provider: CODEX,
    });
    expect([clamped.interactionMode, activeJeonGuModeStop(clamped)]).toEqual([
      "default",
      "guarded",
    ]);
  });
});
