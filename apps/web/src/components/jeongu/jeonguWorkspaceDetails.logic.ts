import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import {
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "../chat/ThreadDetailsUsage.logic";

export interface WorkspaceAccess {
  readonly status: "resolved" | "choose" | "disconnected";
  readonly connected: boolean;
  /** The page shows a bot's earlier thread, not its current one. */
  readonly historical: boolean;
  readonly canWriteSourceControl: boolean;
  readonly canWriteSettings: boolean;
}

/** Why the checkout's branch, Git and script controls are locked; null leaves them usable. */
export function workspaceLocks(access: WorkspaceAccess) {
  const every =
    access.status === "choose"
      ? "Choose a computer to change its checkout."
      : access.status === "disconnected" || !access.connected
        ? "This checkout is offline, so it is read-only."
        : access.historical
          ? "Read-only while you view an earlier thread."
          : null;
  return {
    sourceControl:
      every ??
      (access.canWriteSourceControl ? null : "This connection cannot change source control."),
    scripts:
      every ?? (access.canWriteSettings ? null : "This connection cannot change project scripts."),
  };
}

/** An account to show first, with the model whose limits matter. */
export type QuotaPreference = { readonly instanceId: string; readonly model: string } | null;

/** The account whose limits to show: the picked one, then each preference, then the first left. */
export function resolveQuotaAccount(p: {
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
  readonly preferred: readonly QuotaPreference[];
  readonly picked?: string | null;
}) {
  const modelOf = (id: string) =>
    p.preferred.find((each) => each?.instanceId === id)?.model ?? null;
  const accounts = p.providers.filter((provider) => {
    const { instanceId, enabled, installed, status, availability, auth } = provider;
    if (!enabled || !installed || status === "disabled" || status === "error") return false;
    if (availability === "unavailable" || auth.status === "unauthenticated") return false;
    if (resolveThreadHttpQuotas(instanceId, p.sources).length > 0) return true;
    const limits = resolveThreadDetailsLimits(
      instanceId,
      modelOf(instanceId),
      p.providers,
      p.sources,
      p.now,
    );
    return limits !== null && (limits.kind === "pool" || limitsNotice(limits.limits) === null);
  });
  const provider =
    [p.picked, ...p.preferred.map((each) => each?.instanceId)]
      .map((id) => accounts.find((account) => account.instanceId === id))
      .find((account) => account !== undefined) ?? accounts[0];
  return {
    accounts,
    selected: provider ? { provider, model: modelOf(provider.instanceId) } : null,
  };
}
