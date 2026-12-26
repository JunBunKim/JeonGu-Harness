import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as TeamSetupProposals from "../../../jeongu/TeamSetupProposals.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Both fields stay loose: a decode error would repeat the value, which can hold a secret.
const ProposeTeamSettingsTool = Tool.make("t3_propose_team_settings", {
  description:
    "Show the owner a proposed bot team for this project as a card. Nothing is saved until they accept it. Replaces your earlier card if it is still waiting. Then end your turn.",
  parameters: Schema.Struct({
    summary: Schema.Unknown.annotate({
      description: "Plain-language text: what the team does and why. No secrets.",
    }),
    settings: Schema.Unknown.annotate({
      description: "The team settings object described in your setup instructions.",
    }),
  }),
  success: Schema.Struct({ proposalId: Schema.String, note: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TeamSetupProposals.TeamSetupProposals,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Propose a bot team")
  // Posts a pending card without touching disk, so read-only consultation modes can call it.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.setupConsultationsOnly);

export const TeamSetupToolkit = Toolkit.make(ProposeTeamSettingsTool);
