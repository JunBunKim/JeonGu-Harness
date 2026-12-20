import { WS_METHODS, type EnvironmentId, type WorkflowCounts } from "@t3tools/contracts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "../connection/runtime";

export const jeonguWorkflowCounts = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  { label: "environment-data:jeongu:workflows:counts", tag: WS_METHODS.workflowsCounts },
);

export const jeonguWorkflowCountsAcross = Atom.family((envIdsKey: string) => {
  const sources = (JSON.parse(envIdsKey) as ReadonlyArray<EnvironmentId>).map(
    (id) => [id, jeonguWorkflowCounts({ environmentId: id, input: {} })] as const,
  );
  return Atom.make((get) => {
    const out = new Map<EnvironmentId, WorkflowCounts>();
    for (const [id, atom] of sources) {
      const value = Option.getOrUndefined(AsyncResult.value(get(atom)));
      if (value !== undefined) out.set(id, value);
    }
    return out;
  });
});
