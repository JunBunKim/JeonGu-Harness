import type { makeRoomDrafts } from "@t3tools/client-runtime/state/jeongu-drafts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { WorkflowStartInput, WorkflowStartResult } from "@t3tools/contracts/workflow";

/** Starts what is written. A retry of the same words keeps its key, so it never starts twice. */
export async function startBotMission(
  drafts: ReturnType<typeof makeRoomDrafts>,
  key: string,
  send: (
    input: Omit<WorkflowStartInput, "projectId">,
  ) => Promise<AtomCommandResult<WorkflowStartResult, unknown>>,
) {
  const prompt = drafts.read(key).text.trim();
  if (prompt === "") return null;
  const idempotencyKey = drafts.startSend(key);
  const result = await send({ prompt, idempotencyKey });
  if (result._tag === "Success") drafts.finishSend(key, idempotencyKey);
  return result;
}
