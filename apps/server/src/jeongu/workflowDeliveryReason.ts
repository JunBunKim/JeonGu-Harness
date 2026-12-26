/** The code of a refused delivery. Its subject is the whole reason, as a person reads it. */
export const DELIVERY_OFF = "DELIVERY_OFF";

const OFF = "JeonGu no longer places Bot drafts in your project.";
export const deliveryOff = (runId: string, earlier?: string) =>
  [OFF, `This draft is in .jeongu/bot-staging/${runId}.`, ...(earlier ? [earlier] : [])].join(" ");
export const DELIVERY_UNREAD = `${OFF} JeonGu could not read its record of an earlier delivery of this draft, so look in .jeongu/bot-backup for any original file it had moved.`;
export const deliveryNotUndone = (left: string) =>
  `An earlier delivery was cut off part-way and JeonGu could not undo all of it. Check ${left.replace(/ \[backup:(.*)\]$/, " (copies are in $1)")}.`;

/** The reason for a failure recorded before deliveries were refused, which can only replay. */
export const deliveryHadFailed = (runId: string, code: string, subject: string) => {
  if (code === "ROLLBACK_INCOMPLETE") return deliveryOff(runId, deliveryNotUndone(subject));
  const changed = code === "REVISION_MISMATCH" ? " because files had changed" : "";
  return deliveryOff(runId, `An earlier delivery stopped${changed}.`);
};
