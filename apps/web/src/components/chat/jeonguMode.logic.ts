import type {
  JeonguModeState,
  ProviderDriverKind,
  ProviderInteractionMode,
} from "@t3tools/contracts";

export type JeonGuModeStop = "interrogate" | "guarded" | "direct";
export type JeonGuGovernanceSelection = Pick<
  JeonguModeState,
  "stickyGovernance" | "oneShotGovernance"
>;
export type JeonGuComposerMode = JeonGuGovernanceSelection & {
  readonly interactionMode: ProviderInteractionMode;
};

export const DEFAULT_JEONGU_COMPOSER_MODE: JeonGuComposerMode = {
  interactionMode: "default",
  stickyGovernance: "guarded",
  oneShotGovernance: null,
};

export const CODEX_INTERROGATE_DISABLED_REASON =
  "Interrogate is disabled on Codex threads until sandbox and external MCP verification passes.";
export const UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON =
  "Interrogate is currently enabled only on verified providers (Claude and Antigravity).";

export const isInterrogateSupportedForProvider = (
  provider: ProviderDriverKind | null | undefined,
): boolean => provider === "claudeAgent" || provider === "antigravity";

export const interrogateDisabledReasonForProvider = (
  provider: ProviderDriverKind | null | undefined,
): string | null =>
  isInterrogateSupportedForProvider(provider)
    ? null
    : provider === "codex"
      ? CODEX_INTERROGATE_DISABLED_REASON
      : UNVERIFIED_PROVIDER_INTERROGATE_DISABLED_REASON;

export const clampInteractionModeForProvider = (
  interactionMode: ProviderInteractionMode,
  provider: ProviderDriverKind | null | undefined,
): ProviderInteractionMode =>
  interactionMode === "plan" && !isInterrogateSupportedForProvider(provider)
    ? "default"
    : interactionMode;

export function resolveJeonGuComposerMode(input: {
  readonly interactionMode: ProviderInteractionMode;
  readonly serverState: JeonguModeState | null;
  readonly localOverride: JeonGuGovernanceSelection | null;
  readonly provider: ProviderDriverKind | null | undefined;
}): JeonGuComposerMode {
  const gov = input.localOverride ?? input.serverState ?? DEFAULT_JEONGU_COMPOSER_MODE;
  const clamped = clampInteractionModeForProvider(input.interactionMode, input.provider);
  return {
    interactionMode: clamped,
    stickyGovernance: gov.stickyGovernance,
    oneShotGovernance: clamped === "plan" ? null : gov.oneShotGovernance,
  };
}

export const activeJeonGuModeStop = (mode: JeonGuComposerMode): JeonGuModeStop =>
  mode.interactionMode === "plan"
    ? "interrogate"
    : (mode.oneShotGovernance ?? mode.stickyGovernance) === "direct"
      ? "direct"
      : "guarded";

export const isJeonGuOneShotActive = (mode: JeonGuComposerMode): boolean =>
  mode.interactionMode !== "plan" && mode.oneShotGovernance !== null;

export const isJeonGuDirectPinned = (mode: JeonGuComposerMode): boolean =>
  mode.interactionMode !== "plan" &&
  mode.oneShotGovernance === null &&
  mode.stickyGovernance === "direct";

export const selectJeonGuModeStop = (
  current: JeonGuComposerMode,
  stop: JeonGuModeStop,
  provider: ProviderDriverKind | null | undefined,
): JeonGuComposerMode => {
  if (stop === "interrogate") {
    return isInterrogateSupportedForProvider(provider)
      ? { interactionMode: "plan", stickyGovernance: "guarded", oneShotGovernance: null }
      : current;
  }
  if (stop === "guarded") {
    return DEFAULT_JEONGU_COMPOSER_MODE;
  }
  return activeJeonGuModeStop(current) === "direct"
    ? current
    : { interactionMode: "default", stickyGovernance: "guarded", oneShotGovernance: "direct" };
};

export const toggleJeonGuDirectPin = (current: JeonGuComposerMode): JeonGuComposerMode => {
  if (activeJeonGuModeStop(current) !== "direct") {
    return current;
  }
  return isJeonGuDirectPinned(current)
    ? { interactionMode: "default", stickyGovernance: "guarded", oneShotGovernance: "direct" }
    : { interactionMode: "default", stickyGovernance: "direct", oneShotGovernance: null };
};

export const jeonGuComposerSurfaceTintClass = (mode: JeonGuComposerMode): string | undefined =>
  mode.interactionMode === "plan"
    ? "border-t-2 border-t-amber-500/80 bg-amber-500/[0.04] dark:border-t-amber-400/80 dark:bg-amber-400/[0.05]"
    : isJeonGuDirectPinned(mode)
      ? "border-t-2 border-t-rose-500/85 bg-rose-500/[0.04] dark:border-t-rose-400/85 dark:bg-rose-400/[0.06]"
      : undefined;
