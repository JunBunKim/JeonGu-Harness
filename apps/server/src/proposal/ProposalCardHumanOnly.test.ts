// oxlint-disable effecttsgo/node-builtin-import -- scans the MCP sources on disk.
// Finish line 3a: approval is human-only. The only way to answer a proposal card is the
// WebSocket method a signed-in client calls; no agent-callable MCP tool or CLI command can reach it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import { ProposalToolkit } from "../mcp/toolkits/proposal/tools.ts";

const MCP = NodePath.join(import.meta.dirname, "..", "mcp");
const CLI = NodePath.join(import.meta.dirname, "..", "cli");

const sources = (dir: string): Array<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });

const PROPOSAL_MUTATION_PATTERNS = [
  /proposalCardAnswerRequest/u,
  /proposalCardRefresh/u,
  /"proposal_card\.record"/u,
  /proposalDecisions/u,
  /proposalReply/u,
  /"team_setup_proposal\.record"/u,
  /answerAsPerson/u,
] as const;

const scanForProposalMutations = (root: string, label: string): Array<string> =>
  sources(root).flatMap((file) => {
    const text = NodeFS.readFileSync(file, "utf8");
    const patterns: Array<RegExp | null> = [
      ...PROPOSAL_MUTATION_PATTERNS,
      /\.(answer|reply|refresh)\(/u.test(text) && /ProposalCardService/u.test(text)
        ? /ProposalCardService/u
        : null,
    ];
    return patterns.flatMap((pattern) =>
      pattern !== null && pattern.test(text)
        ? [`${label}/${NodePath.relative(root, file)}: ${pattern}`]
        : [],
    );
  });

describe("proposal approval is human-only", () => {
  it("the proposal toolkit only shows cards", () => {
    assert.deepStrictEqual(Object.keys(ProposalToolkit.tools), ["t3_propose"]);
  });

  it("no MCP or CLI source answers or records a proposal card", () => {
    assert.deepStrictEqual(
      [...scanForProposalMutations(MCP, "mcp"), ...scanForProposalMutations(CLI, "cli")],
      [],
    );
  });

  it("t3_pending_request answers only provider requests, never a card", () => {
    const handlers = NodeFS.readFileSync(
      NodePath.join(MCP, "toolkits", "thread", "handlers.ts"),
      "utf8",
    );
    assert.match(
      handlers,
      /item\.type === "user_input_request" && item\.requestId === input\.requestId/u,
    );
    assert.notMatch(handlers, /system_notice|proposalCard/u);
  });
});
