import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { CapturedBotCheckout } from "./components/jeongu/botCheckout";

/**
 * Snapshots the thread after `threadRef` in the list; null falls back to creating a new thread.
 * `botCheckout` is the Bot checkout read when the user sent, before anything it waited for.
 */
type PlanAdvanceToNextThread = (
  threadRef: ScopedThreadRef,
  botCheckout?: CapturedBotCheckout | null,
) => (() => void) | null;

let registeredPlanner: PlanAdvanceToNextThread | null = null;

export function registerAdvanceToNextThread(planner: PlanAdvanceToNextThread): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

/** Null means no sidebar is mounted to supply the list order. */
export function planAdvanceToNextThread(
  ...args: Parameters<PlanAdvanceToNextThread>
): (() => void) | null {
  return registeredPlanner?.(...args) ?? null;
}
