import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const err = (code: "capability_denied" | "orchestration_error", message: string) =>
  new C.OrchestratorMcpFailure({ code, message });
const make = (callerId: C.ThreadId | null, blocked: ReadonlySet<C.ThreadId> | null) => {
  const isBlocked = (id: C.ThreadId) =>
    callerId !== null && id !== callerId && (blocked === null || blocked.has(id));
  return {
    isBlocked,
    isInheritedBlocked: (targetId: C.ThreadId, srcId: C.ThreadId) =>
      callerId !== null && (blocked === null ? srcId !== targetId : isBlocked(srcId)),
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
