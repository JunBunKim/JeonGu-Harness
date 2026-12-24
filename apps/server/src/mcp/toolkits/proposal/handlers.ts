import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ProposalCardService from "../../../proposal/ProposalCardService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ProposalToolkit } from "./tools.ts";

const handlers = {
  t3_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const proposals = yield* ProposalCardService.ProposalCardService;
      if (scope.thread === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "t3_propose shows a card in the calling thread, and this call has none.",
        });
      }
      return yield* proposals.propose(input, scope.thread.threadId).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code:
                error._tag === "ProposalProposeError" && error.code === "STORAGE"
                  ? "orchestration_error"
                  : "invalid_request",
              message: error.message,
            }),
        ),
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ProposalToolkit.tools>;

export const layer = McpToolAccess.toLayer(ProposalToolkit, handlers);
