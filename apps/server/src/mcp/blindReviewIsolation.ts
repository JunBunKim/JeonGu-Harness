import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as P from "../orchestration-v2/ProjectionStore.ts";

const err = (code: "capability_denied" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });
type Sender = Pick<OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">;
type ThreadRef = Pick<OrchestrationV2AppThread, "id" | "lineage">;
const make = (callerId: ThreadId | null, blocked: ReadonlySet<ThreadId> | null) => {
  const isBlocked = (id: ThreadId) =>
    callerId !== null && id !== callerId && (blocked === null || blocked.has(id));
  const blk = (id: ThreadId | null | undefined) => id != null && isBlocked(id);
  return {
    isReview: callerId !== null,
    isBlocked,
    isInheritedBlocked: (targetId: ThreadId, srcId: ThreadId) =>
      callerId !== null && (blocked === null ? srcId !== targetId : isBlocked(srcId)),
    isSenderBlocked: (m: Sender) => blk(m.senderThreadId) || blk(m.linkedSender?.threadId),
    redactParent: (id: ThreadId | null) => (blk(id) ? null : id),
    searchFilter: blocked
      ? { excludeThreadIds: blocked }
      : callerId
        ? { onlyThreadId: callerId }
        : {},
    assertAllowed: (id: ThreadId, alias?: ThreadId | null) =>
      isBlocked(id) || (alias != null && isBlocked(alias))
        ? Effect.fail(err("capability_denied", "Blind review subagents cannot access ancestors."))
        : Effect.void,
  };
};
const NONE = make(null, null);
export type BlindReviewScope = ReturnType<typeof make>;
type Anc<E> = { getLineageAncestors(id: ThreadId): Effect.Effect<P.LineageAncestorsResult, E> };
export const resolveBlindReviewPolicy = <E>(store: Anc<E>, t: ThreadRef | null | undefined) =>
  t?.lineage.relationshipToParent !== "subagent" || t.lineage.delegatedRole !== "review"
    ? Effect.succeed(NONE)
    : store.getLineageAncestors(t.id).pipe(
        Effect.map((r) => make(t.id, r.status === "ok" ? r.blockedIds : null)),
        Effect.orElseSucceed(() => make(t.id, null)),
      );

export const resolveBlindReviewScope = Effect.fn("mcp.resolveBlindReviewScope")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getLineageAncestors">,
  caller: Pick<OrchestrationV2AppThread, "id" | "lineage"> | undefined,
) {
  const lin = caller?.lineage;
  if (lin?.relationshipToParent !== "subagent" || lin.delegatedRole !== "review") return NONE;
  const res = yield* threads
    .getLineageAncestors(caller!.id)
    .pipe(
      Effect.mapError(() => err("orchestration_error", "The operation could not be completed.")),
    );
  return make(caller!.id, res.status === "ok" ? res.blockedIds : null);
});
