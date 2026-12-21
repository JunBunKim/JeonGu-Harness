import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as P from "../orchestration-v2/ProjectionStore.ts";

const err = (code: "capability_denied" | "orchestration_error", message: string) =>
  new C.OrchestratorMcpFailure({ code, message });
type Sender = Pick<C.OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">;
type ThreadRef = Pick<C.OrchestrationV2AppThread, "id" | "lineage">;
const make = (callerId: C.ThreadId | null, blocked: ReadonlySet<C.ThreadId> | null) => {
  const isBlocked = (id: C.ThreadId) =>
    callerId !== null && id !== callerId && (blocked === null || blocked.has(id));
  const blk = (id: C.ThreadId | null | undefined) => id != null && isBlocked(id);
  return {
    isReview: callerId !== null,
    isBlocked,
    isInheritedBlocked: (targetId: C.ThreadId, srcId: C.ThreadId) =>
      callerId !== null && (blocked === null ? srcId !== targetId : isBlocked(srcId)),
    isSenderBlocked: (m: Sender) => blk(m.senderThreadId) || blk(m.linkedSender?.threadId),
    redactParent: (id: C.ThreadId | null) => (blk(id) ? null : id),
    searchFilter: blocked
      ? { excludeThreadIds: blocked }
      : callerId
        ? { onlyThreadId: callerId }
        : {},
    assertAllowed: (id: C.ThreadId, alias?: C.ThreadId | null) =>
      isBlocked(id) || (alias != null && isBlocked(alias))
        ? Effect.fail(err("capability_denied", "Blind review subagents cannot access ancestors."))
        : Effect.void,
  };
};
const NONE = make(null, null);
export type BlindReviewScope = ReturnType<typeof make>;
type Anc<E> = { getLineageAncestors(id: C.ThreadId): Effect.Effect<P.LineageAncestorsResult, E> };
export const resolveBlindReviewPolicy = <E>(store: Anc<E>, t: ThreadRef | null | undefined) =>
  t?.lineage.relationshipToParent !== "subagent" || t.lineage.delegatedRole !== "review"
    ? Effect.succeed(NONE)
    : store.getLineageAncestors(t.id).pipe(
        Effect.map((r) => make(t.id, r.status === "ok" ? r.blockedIds : null)),
        Effect.orElseSucceed(() => make(t.id, null)),
      );

export const resolveBlindReviewScope = Effect.fn("mcp.resolveBlindReviewScope")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getLineageAncestors">,
  caller: Pick<C.OrchestrationV2AppThread, "id" | "lineage"> | undefined,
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
