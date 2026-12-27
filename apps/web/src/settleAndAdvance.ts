import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { CapturedBotCheckout } from "./components/jeongu/botCheckout";

/** The Bot checkout read before the menu or dialog that chose the action, if one did. */
type OpenedBotCheckout = CapturedBotCheckout | null | undefined;
type SettleAndAdvance = (threadRef: ScopedThreadRef, botCheckout?: OpenedBotCheckout) => void;

let registeredSettleAndAdvance: SettleAndAdvance | null = null;

export function registerSettleAndAdvance(handler: SettleAndAdvance): () => void {
  registeredSettleAndAdvance = handler;
  return () => {
    if (registeredSettleAndAdvance === handler) registeredSettleAndAdvance = null;
  };
}

/** False means no sidebar is mounted; settle in place. */
export function settleAndAdvance(
  threadRef: ScopedThreadRef,
  botCheckout?: OpenedBotCheckout,
): boolean {
  if (!registeredSettleAndAdvance) return false;
  registeredSettleAndAdvance(threadRef, botCheckout);
  return true;
}

type SnoozeChoice = { readonly snoozedUntil: string };
type SnoozeAndAdvance = (
  threadRef: ScopedThreadRef,
  choice: SnoozeChoice,
  botCheckout?: OpenedBotCheckout,
) => void;

let registeredSnoozeAndAdvance: SnoozeAndAdvance | null = null;

export function registerSnoozeAndAdvance(handler: SnoozeAndAdvance): () => void {
  registeredSnoozeAndAdvance = handler;
  return () => {
    if (registeredSnoozeAndAdvance === handler) registeredSnoozeAndAdvance = null;
  };
}

/** False means no sidebar is mounted; snooze in place. */
export function snoozeAndAdvance(
  threadRef: ScopedThreadRef,
  choice: SnoozeChoice,
  botCheckout?: OpenedBotCheckout,
): boolean {
  if (!registeredSnoozeAndAdvance) return false;
  registeredSnoozeAndAdvance(threadRef, choice, botCheckout);
  return true;
}
