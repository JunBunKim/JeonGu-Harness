// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned mode control intentionally avoids upstream i18n JSON edits
import type { ProviderDriverKind } from "@t3tools/contracts";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  activeJeonGuModeStop,
  interrogateDisabledReasonForProvider,
  isJeonGuOneShotActive,
  isJeonGuOneShotDisabled,
  ONE_SHOT_INTERROGATE_DISABLED_REASON,
  ONE_SHOT_STICKY_DIRECT_DISABLED_REASON,
  selectJeonGuModeStop,
  toggleJeonGuOneShot,
  type JeonGuComposerMode,
  type JeonGuModeStop,
} from "./jeonguMode.logic";

const BANNERS = {
  interrogate: [
    "warning",
    "interrogate",
    "Interrogate",
    "Read-only planning. Switch to Guarded or Direct to edit.",
  ],
  oneShot: ["outline", "direct-1x", "Direct (1×)", "This turn only. Reverts to Guarded next turn."],
  direct: [
    "destructive",
    "direct",
    "Direct",
    "Sticky direct execution. Fixed Safety Floor stays active.",
  ],
} as const;

export function JeonGuModeBadge({ mode }: { readonly mode: JeonGuComposerMode }) {
  const stop = activeJeonGuModeStop(mode);
  if (stop === "guarded") return null;
  const [variant, id, label, detail] =
    stop === "interrogate"
      ? BANNERS.interrogate
      : isJeonGuOneShotActive(mode)
        ? BANNERS.oneShot
        : BANNERS.direct;
  return (
    <div className="flex items-center gap-2 px-4 pt-2" data-jeongu-mode-banner={stop}>
      <Badge variant={variant} size="sm" data-jeongu-mode-badge={id}>
        {label}
      </Badge>
      <span className="text-muted-foreground text-xs">{detail}</span>
    </div>
  );
}

export function JeonGuModeControl({
  mode,
  provider,
  disabled = false,
  onModeChange,
}: {
  readonly mode: JeonGuComposerMode;
  readonly provider: ProviderDriverKind | null | undefined;
  readonly disabled?: boolean;
  readonly onModeChange: (next: JeonGuComposerMode) => void;
}) {
  const activeStop = activeJeonGuModeStop(mode);
  const oneShot = isJeonGuOneShotActive(mode);
  const interrogateDisabledReason = interrogateDisabledReasonForProvider(provider);
  const oneShotDisabled = disabled || isJeonGuOneShotDisabled(mode);
  const onStop = (values: ReadonlyArray<string>) => {
    const picked = values[0] ?? (oneShot ? activeStop : undefined);
    if (picked !== "interrogate" && picked !== "guarded" && picked !== "direct") return;
    if (picked !== activeStop || oneShot)
      onModeChange(selectJeonGuModeStop(mode, picked as JeonGuModeStop, provider));
  };
  const interrogateItem = (
    <ToggleGroupItem
      value="interrogate"
      disabled={disabled || interrogateDisabledReason !== null}
      aria-label="Interrogate mode"
      data-jeongu-mode-stop="interrogate"
    >
      Interrogate
    </ToggleGroupItem>
  );
  const oneShotTip =
    activeStop === "interrogate"
      ? ONE_SHOT_INTERROGATE_DISABLED_REASON
      : activeStop === "direct" && !oneShot
        ? ONE_SHOT_STICKY_DIRECT_DISABLED_REASON
        : oneShot
          ? "Direct applies to this turn only; next turn reverts to Guarded."
          : "Apply Direct for this turn only (reverts to Guarded).";
  return (
    <div
      data-jeongu-mode-control="true"
      data-jeongu-mode-active={activeStop}
      data-jeongu-mode-oneshot-active={oneShot ? "true" : "false"}
      className="ms-1.5 flex shrink-0 items-center gap-1"
    >
      <ToggleGroup
        variant="segmented"
        size="segmented"
        value={[activeStop]}
        onValueChange={onStop}
        aria-label="JeonGu execution mode"
      >
        {interrogateDisabledReason === null ? (
          interrogateItem
        ) : (
          <SharedTooltipTrigger
            label={interrogateDisabledReason}
            side="top"
            render={<span className="inline-flex" />}
          >
            {interrogateItem}
          </SharedTooltipTrigger>
        )}
        <ToggleGroupItem
          value="guarded"
          disabled={disabled}
          aria-label="Guarded mode"
          data-jeongu-mode-stop="guarded"
        >
          Guarded
        </ToggleGroupItem>
        <ToggleGroupItem
          value="direct"
          disabled={disabled}
          aria-label="Direct mode"
          data-jeongu-mode-stop="direct"
        >
          Direct
        </ToggleGroupItem>
      </ToggleGroup>
      <SharedTooltipTrigger label={oneShotTip} side="top" render={<span className="inline-flex" />}>
        <Toggle
          variant="outline"
          size="segmented"
          pressed={oneShot}
          disabled={oneShotDisabled}
          onPressedChange={() => {
            if (!oneShotDisabled) onModeChange(toggleJeonGuOneShot(mode));
          }}
          aria-label="This turn only (1×)"
          data-jeongu-mode-oneshot="true"
        >
          1×
        </Toggle>
      </SharedTooltipTrigger>
    </div>
  );
}
