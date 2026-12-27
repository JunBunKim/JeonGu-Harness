import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { msg, T, useGT, useMessages } from "gt-react";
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
    msg("Interrogate"),
    msg("Read-only planning. Switch to Guarded or Direct to edit."),
  ],
  oneShot: [
    "outline",
    "direct-once",
    msg("Direct · 1 turn"),
    msg("This turn only. Reverts to Guarded next turn. Pin to keep for this thread."),
  ],
  direct: [
    "destructive",
    "direct-pinned",
    msg("Direct · Pinned"),
    msg("Pinned for this thread. Fixed Safety Floor stays active."),
  ],
} as const;

export function JeonGuModeBadge({ mode }: { readonly mode: JeonGuComposerMode }) {
  const m = useMessages();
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
        {m(label)}
      </Badge>
      <span className="text-muted-foreground text-xs">{m(detail)}</span>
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
  const gt = useGT();
  const m = useMessages();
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
      aria-label={gt`Interrogate mode`}
      data-jeongu-mode-stop="interrogate"
    >
      <T>Interrogate</T>
    </ToggleGroupItem>
  );
  const pinTip = directPinned
    ? gt`Pinned to Direct for this thread. Click to switch back to this turn only.`
    : gt`Pin Direct for this whole thread (currently this turn only).`;
  return (
    <div
      data-jeongu-mode-control="true"
      data-jeongu-mode-active={activeStop}
      data-jeongu-mode-oneshot-active={oneShot ? "true" : "false"}
      data-jeongu-mode-direct-pinned={directPinned ? "true" : "false"}
      className="ms-1.5 flex shrink-0 items-center gap-1 @max-md/composer-surface:order-first @max-md/composer-surface:ms-0 @max-md/composer-surface:basis-full"
    >
      <ToggleGroup
        variant="segmented"
        size="segmented"
        value={[activeStop]}
        onValueChange={onStop}
        aria-label={gt`JeonGu execution mode`}
      >
        {interrogateDisabledReason === null ? (
          interrogateItem
        ) : (
          <SharedTooltipTrigger
            label={m(interrogateDisabledReason)}
            side="top"
            render={<span className="inline-flex" />}
          >
            {interrogateItem}
          </SharedTooltipTrigger>
        )}
        <ToggleGroupItem
          value="guarded"
          disabled={disabled}
          aria-label={gt`Guarded mode`}
          data-jeongu-mode-stop="guarded"
        >
          <T>Guarded</T>
        </ToggleGroupItem>
        <ToggleGroupItem
          value="direct"
          disabled={disabled}
          aria-label={gt`Direct mode (this turn only)`}
          data-jeongu-mode-stop="direct"
        >
          <T>Direct</T>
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
            aria-label={directPinned ? gt`Unpin Direct mode` : gt`Pin Direct for whole thread`}
            data-jeongu-mode-pin="true"
          >
            <PinIcon className={directPinned ? "size-3.5 fill-current" : "size-3.5"} />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
