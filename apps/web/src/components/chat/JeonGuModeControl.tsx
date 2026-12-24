// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned mode control intentionally avoids upstream i18n JSON edits
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { PinIcon } from "lucide-react";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  activeJeonGuModeStop,
  interrogateDisabledReasonForProvider,
  isJeonGuDirectPinned,
  isJeonGuOneShotActive,
  selectJeonGuModeStop,
  toggleJeonGuDirectPin,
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
  oneShot: [
    "outline",
    "direct-once",
    "Direct · 1 turn",
    "This turn only. Reverts to Guarded next turn. Pin to keep for this thread.",
  ],
  direct: [
    "destructive",
    "direct-pinned",
    "Direct · Pinned",
    "Pinned for this thread. Fixed Safety Floor stays active.",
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
  const directPinned = isJeonGuDirectPinned(mode);
  const interrogateDisabledReason = interrogateDisabledReasonForProvider(provider);
  const onStop = (values: ReadonlyArray<string>) => {
    const picked = values[0];
    if (picked !== "interrogate" && picked !== "guarded" && picked !== "direct") return;
    if (picked !== activeStop) {
      onModeChange(selectJeonGuModeStop(mode, picked as JeonGuModeStop, provider));
    }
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
  const pinTip = directPinned
    ? "Pinned to Direct for this thread. Click to switch back to this turn only."
    : "Pin Direct for this whole thread (currently this turn only).";
  return (
    <div
      data-jeongu-mode-control="true"
      data-jeongu-mode-active={activeStop}
      data-jeongu-mode-oneshot-active={oneShot ? "true" : "false"}
      data-jeongu-mode-direct-pinned={directPinned ? "true" : "false"}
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
          aria-label="Direct mode (this turn only)"
          data-jeongu-mode-stop="direct"
        >
          Direct
        </ToggleGroupItem>
      </ToggleGroup>
      {activeStop === "direct" ? (
        <SharedTooltipTrigger label={pinTip} side="top" render={<span className="inline-flex" />}>
          <Toggle
            variant="outline"
            size="segmented"
            pressed={directPinned}
            disabled={disabled}
            onPressedChange={() => {
              if (!disabled) onModeChange(toggleJeonGuDirectPin(mode));
            }}
            aria-label={directPinned ? "Unpin Direct mode" : "Pin Direct for whole thread"}
            data-jeongu-mode-pin="true"
          >
            <PinIcon className={directPinned ? "size-3.5 fill-current" : "size-3.5"} />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
