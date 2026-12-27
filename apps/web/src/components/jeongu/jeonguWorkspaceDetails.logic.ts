import {
  checkBotThread,
  type BotThread,
  type ThreadPointer,
  type ThreadPointerEntry,
} from "@t3tools/client-runtime/bot-team";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-react";
import {
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "../chat/ThreadDetailsUsage.logic";

export interface WorkspaceAccess {
  readonly status: "resolved" | "choose" | "disconnected";
  readonly connected: boolean;
  /** The page shows a bot's earlier thread, not its current one. */
  readonly historical: boolean;
  /** Why the inspected thread's checkout is unknown; null when it is known. */
  readonly checkoutLock: string | null;
  readonly canWriteSourceControl: boolean;
  /** True without a thread, whose branch would otherwise follow a switch. */
  readonly canOperateThread: boolean;
  readonly canWriteSettings: boolean;
}

/** Why nothing may run in or open from the checkout, as `msg`; null leaves its tools usable. */
export function botToolsLock(
  access: Pick<WorkspaceAccess, "status" | "connected" | "historical" | "checkoutLock">,
): string | null {
  return access.status === "choose"
    ? msg("Choose a computer to change its checkout.")
    : access.status === "disconnected" || !access.connected
      ? msg("This checkout is offline, so it is read-only.")
      : access.historical
        ? msg("Read-only while you view an earlier thread.")
        : access.checkoutLock;
}

/** Why the checkout's branch, Git and script controls are locked, as `msg`; null leaves them usable. */
export function workspaceLocks(access: WorkspaceAccess) {
  const tools = botToolsLock(access);
  const sourceControl =
    tools ??
    (access.canWriteSourceControl ? null : msg("This connection cannot change source control."));
  return {
    tools,
    sourceControl,
    branch:
      sourceControl ??
      (access.canOperateThread ? null : msg("This connection cannot change the thread's branch.")),
    scripts:
      tools ??
      (access.canWriteSettings ? null : msg("This connection cannot change project scripts.")),
  };
}

const historyTime = (entry: ThreadPointerEntry) => Date.parse(entry.to ?? entry.from ?? "") || 0;

/** The bot's thread to show: the picked earlier one, then its current one, then its last one. */
export function selectInspectedBotThread(
  thread: ThreadPointer | undefined,
  pickedTid: string | null,
): { readonly threadId: ThreadId | null; readonly isEarlier: boolean } {
  const current = thread?.current ?? null;
  const history = thread?.history ?? [];
  const picked = history.find((entry) => entry.threadId === pickedTid);
  const latest = history.length
    ? history.reduce((a, b) => (historyTime(a) > historyTime(b) ? a : b))
    : null;
  const target = picked?.threadId ?? current ?? latest?.threadId ?? null;
  return {
    threadId: target === null ? null : ThreadId.make(target),
    isEarlier: target !== null && target !== current,
  };
}

type CheckoutThread = BotThread & Pick<OrchestrationV2ThreadProjection["thread"], "worktreePath">;

const CHECKOUT_LOCK = {
  unreadable: msg("Could not read this bot's thread pointer, so its checkout is locked."),
  deleted: msg("This thread no longer exists, so its checkout is unknown."),
  "other-project": msg("This thread belongs to another project, so its checkout is locked."),
  archived: msg("This thread is archived, so its checkout is locked."),
  checking: msg("Read-only until this bot's thread loads."),
} as const;

/**
 * The folder a bot's thread works in. Only a live thread of this project can name it; anything
 * else leaves it unknown and locked, since the project folder may not be where that thread worked.
 */
export function resolveBotCheckout<P extends { readonly thread: CheckoutThread }>(p: {
  /** The bot may have a thread that `threadId` does not show. */
  readonly threadPointerUnreadable: boolean;
  readonly threadId: ThreadId | null;
  readonly status: EnvironmentThreadStatus;
  /** The server has answered for the thread since it was opened, not only on an earlier visit. */
  readonly confirmed: boolean;
  readonly projection: P | null;
  readonly project: { readonly id: ProjectId; readonly root: string };
}): { readonly projection: P | null; readonly cwd: string | null; readonly lock: string | null } {
  const { projection, project } = p;
  const thread = projection?.thread;
  const check = checkBotThread({
    pointerUnreadable: p.threadPointerUnreadable,
    threadId: p.threadId,
    state: p,
    thread,
    projectId: project.id,
  });
  if (check === "none") return { projection: null, cwd: project.root, lock: null };
  if (!thread || check !== "confirmed")
    return {
      projection: null,
      cwd: null,
      lock: CHECKOUT_LOCK[check === "confirmed" ? "checking" : check],
    };
  return { projection, cwd: thread.worktreePath ?? project.root, lock: null };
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
