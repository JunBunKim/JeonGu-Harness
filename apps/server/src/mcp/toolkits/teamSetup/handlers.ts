import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as TeamSetupProposals from "../../../jeongu/TeamSetupProposals.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TeamSetupToolkit } from "./tools.ts";

const handlers = {
  t3_propose_team_settings: McpToolAccess.proposesTeamSetup(({ summary, settings }, threadId) =>
    Effect.gen(function* () {
      const proposals = yield* TeamSetupProposals.TeamSetupProposals;
      const { proposalId } = yield* proposals
        .propose(threadId, { summary: typeof summary === "string" ? summary : "", settings })
        .pipe(
          Effect.mapError(
            ({ problem }) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: problem }),
          ),
        );
      return { proposalId, note: "The card is shown. End your turn and wait for the owner." };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof TeamSetupToolkit.tools>;

export const layer = McpToolAccess.toLayer(TeamSetupToolkit, handlers);
