import type {
  WorkflowEnforcementStatus,
  WorkflowGetThreadEnforcementInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { computeRolePolicyEnforcementTier, WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";

export class WorkflowTeamRoom extends Context.Service<
  WorkflowTeamRoom,
  {
    readonly getThreadEnforcement: (
      input: WorkflowGetThreadEnforcementInput,
    ) => Effect.Effect<WorkflowEnforcementStatus, Workflows.WorkflowInputError>;
  }
>()("t3/jeongu/WorkflowTeamRoom") {}

const make = Effect.gen(function* () {
  const rolePolicies = yield* WorkflowRolePolicyStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  return WorkflowTeamRoom.of({
    getThreadEnforcement: Effect.fn("WorkflowTeamRoom.getThreadEnforcement")(function* (input) {
      const here = yield* environment.getEnvironmentId;
      const isLinkedEnvironment = input.environmentId !== undefined && input.environmentId !== here;
      const rolePolicy = yield* rolePolicies
        .get(input.threadId)
        .pipe(
          Effect.mapError((error) => new Workflows.WorkflowInputError({ problem: error.message })),
        );
      if (isLinkedEnvironment) {
        return computeRolePolicyEnforcementTier({ rolePolicy, isLinkedEnvironment: true });
      }
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const allProviders = yield* providers.getProviders;
      const driver =
        shell === null
          ? null
          : (allProviders.find((p) => p.instanceId === shell.modelSelection.instanceId)?.driver ??
            null);
      return computeRolePolicyEnforcementTier({ driver, rolePolicy, isLinkedEnvironment: false });
    }),
  });
});

export const layer = Layer.effect(WorkflowTeamRoom, make);
