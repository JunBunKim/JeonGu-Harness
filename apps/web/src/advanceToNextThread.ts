import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/** Snapshots the thread after `threadRef` in the list; null falls back to creating a new thread. */
type PlanAdvanceToNextThread = (threadRef: ScopedThreadRef) => (() => void) | null;

let registeredPlanner: PlanAdvanceToNextThread | null = null;

export function registerAdvanceToNextThread(planner: PlanAdvanceToNextThread): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

/** Null means no sidebar is mounted to supply the list order. */
export function planAdvanceToNextThread(threadRef: ScopedThreadRef): (() => void) | null {
  return registeredPlanner?.(threadRef) ?? null;
}
