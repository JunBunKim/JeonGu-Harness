import {
  OrchestratorMcpFailure,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const err = (code: "capability_denied" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });
const guard = (
  isBlocked: (id: ThreadId) => boolean,
  isInheritedBlocked: (targetId: ThreadId, srcId: ThreadId) => boolean,
  searchFilter: {
    readonly excludeThreadIds?: ReadonlySet<ThreadId>;
    readonly onlyThreadId?: ThreadId;
  },
) => ({
  isBlocked,
  isInheritedBlocked,
  searchFilter,
  assertAllowed: (id: ThreadId, alias?: ThreadId | null) =>
    isBlocked(id) || (alias != null && isBlocked(alias))
      ? Effect.fail(err("capability_denied", "Blind review subagents cannot access ancestors."))
      : Effect.void,
});
const NONE = guard(
  () => false,
  () => false,
  {},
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
  if (res.status !== "ok")
    return guard(
      (id) => id !== caller!.id,
      (t, s) => s !== t,
      { onlyThreadId: caller!.id },
    );
  const blocked = (id: ThreadId) => id !== caller!.id && res.blockedIds.has(id);
  return guard(blocked, (_t, s) => blocked(s), { excludeThreadIds: res.blockedIds });
});
