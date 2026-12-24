import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProposalCardService from "../../../proposal/ProposalCardService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Approval is human-only: this toolkit shows a card and has no tool that answers one.
const ProposeTool = Tool.make("t3_propose", {
  description:
    "Show the user a proposal for approval as a card. Pass the absolute path of a Markdown draft saved in this thread's workspace (never %TEMP%), with `## Summary` (`You want:`, `Changes:`, `Decision:`). T3 reads it once, hashes it and checks T3's own records for a cross-family review whose brief carried `PROPOSAL_SHA256:` for that exact hash; without an accepted one, plain Approve is locked. Then end your turn.",
  parameters: Schema.Struct({
    draftPath: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Absolute path of the draft inside this thread's workspace.",
    }),
    title: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    status: Schema.Literal("shown"),
    turnItemId: Schema.String,
    sha256: Schema.String,
    gate: Schema.String,
    approvalLocked: Schema.Boolean,
    note: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProposalCardService.ProposalCardService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Show a proposal for approval")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ProposalToolkit = Toolkit.make(ProposeTool);
