import { resolveRolloverThreshold } from "@t3tools/contracts/contextRollover";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import {
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../../providerInstances";

function providerSupportsManualCompaction(
  provider: ProviderInstanceEntry | null | undefined,
): boolean {
  return provider?.snapshot.slashCommands.some((command) => command.name === "compact") ?? false;
}

export function hasAvailableCompactionProvider(input: {
  readonly providers: ReadonlyArray<ProviderInstanceEntry>;
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId | null;
  readonly lockedInstanceId: ProviderInstanceId | null;
}): boolean {
  const driverProviders = input.providers.filter(
    (provider) => provider.driverKind === input.driverKind,
  );
  const lockedContinuationGroupKey = input.lockedInstanceId
    ? driverProviders.find((provider) => provider.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey
    : undefined;
  const compatibleProviders = lockedContinuationGroupKey
    ? driverProviders.filter(
        (provider) => provider.continuationGroupKey === lockedContinuationGroupKey,
      )
    : driverProviders;

  return providerSupportsManualCompaction(
    resolveSelectableProviderInstanceEntry(compatibleProviders, input.instanceId ?? undefined),
  );
}

export function resolveContextWindowThreshold(input: {
  readonly autoCompactThreshold?: number | null | undefined;
  readonly nativeContextRollover: boolean;
  readonly driver?: string | undefined;
  readonly maxTokens?: number | null | undefined;
}): { readonly kind: "rollover" | "compaction"; readonly threshold: number } | null {
  if (input.nativeContextRollover) {
    return {
      kind: "rollover",
      threshold: resolveRolloverThreshold(input.driver ?? "", input.maxTokens ?? undefined),
    };
  }
  if (typeof input.autoCompactThreshold === "number" && input.autoCompactThreshold > 0) {
    return { kind: "compaction", threshold: input.autoCompactThreshold };
  }
  return null;
}

export function formatContextWindowCompactionMessage(
  autoCompactThreshold?: number | null,
  resolve: MessageResolver = mSource,
  locale?: string,
): string {
  if (typeof autoCompactThreshold === "number" && autoCompactThreshold > 0) {
    return resolve(
      msg`Compacts automatically at about ${{ tokens: autoCompactThreshold.toLocaleString(locale) }} tokens.`,
    );
  }
  return resolve(msg("Context compacts automatically when needed."));
}

export function formatContextWindowRolloverMessage(
  thresholdTokens: number,
  resolve: MessageResolver = mSource,
  locale?: string,
): string {
  return resolve(
    msg`Rolls over cleanly at about ${{ tokens: thresholdTokens.toLocaleString(locale) }} tokens.`,
  );
}
