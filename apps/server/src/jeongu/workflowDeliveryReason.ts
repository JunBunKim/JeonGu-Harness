import * as Predicate from "effect/Predicate";

/** The code of a refused delivery. Its subject is the whole reason, as a person reads it. */
export const DELIVERY_OFF = "DELIVERY_OFF";

const OFF = "JeonGu no longer places Bot drafts in your project.";
export const deliveryOff = (runId: string, earlier?: string) =>
  [OFF, `This draft is in .jeongu/bot-staging/${runId}.`, ...(earlier ? [earlier] : [])].join(" ");
export const DELIVERY_UNREAD = `${OFF} JeonGu could not read its record of an earlier delivery of this draft, so look in .jeongu/bot-backup for any original file it had moved.`;
export const deliveryNotUndone = (left: string) =>
  `An earlier delivery was cut off part-way and JeonGu could not undo all of it. Check ${left.replace(/ \[backup:(.*)\]$/, " (copies are in $1)")}.`;

/**
 * Why a run whose body failed with `error` ends for good; undefined when no delivery failed it.
 * A failure recorded before deliveries were refused replays as itself, for a script that caught it.
 */
export const deliveryEndReason = (error: unknown, runId: string): string | undefined => {
  if (!Predicate.isTagged(error, "WorkflowTeamError")) return undefined;
  const { code, subject } = error as { readonly code?: unknown; readonly subject?: unknown };
  if (code === DELIVERY_OFF) return String(subject);
  if (code === "ROLLBACK_INCOMPLETE") return deliveryOff(runId, deliveryNotUndone(String(subject)));
  if (code === "REVISION_MISMATCH") {
    return deliveryOff(runId, "An earlier delivery stopped because files had changed.");
  }
  return undefined;
};
