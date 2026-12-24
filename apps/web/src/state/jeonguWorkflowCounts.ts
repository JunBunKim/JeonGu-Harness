import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { createEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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
