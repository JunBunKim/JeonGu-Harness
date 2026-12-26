import { buildTeamSetupProposalView } from "@t3tools/client-runtime/team-setup-proposal";
import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type BotTeamSettings,
  type TeamSetupProposal,
  type WorkflowAnswerTeamSetupProposalInput,
  WorkflowRequestError,
} from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { proposalAnswerStateAtom } from "./proposalCardState.ts";
import { answerTeamSetupProposal } from "./teamSetupProposalState.ts";

const chat = ThreadId.make("setup-chat");
const settings: BotTeamSettings = {
  version: 1,
  coordinator: { preset: "default" },
  makers: [{ id: "writer", name: "Writer", job: "Draft copy", writeRoots: ["drafts"] }],
  check: { mode: "scoped_copy", command: "node", args: ["check.mjs"], files: ["check.mjs"] },
  reviewer: { enabled: false },
};
const proposal: TeamSetupProposal = {
  proposalId: "p1",
  originatingThreadId: chat,
  projectId: ProjectId.make("project"),
  summary: "A writing team",
  beforeSettings: null,
  proposedSettings: settings,
  enforcementBadges: [],
  directDraftWarning: null,
  checkFiles: [],
  expectedRevision: "rev-1",
  status: "pending",
};

it("sends only the answers the card still allows, for the revision shown, and keeps a refusal", async () => {
  const registry = AtomRegistry.make();
  const sent: WorkflowAnswerTeamSetupProposalInput[] = [];
  let reply: AsyncResult.AsyncResult<void, unknown> = AsyncResult.success(undefined);
  const stateAtom = proposalAnswerStateAtom(EnvironmentId.make("env"), TurnItemId.make("i"), false);
  const press = (
    action: "accept" | "decline",
    now: { access?: boolean; bots?: boolean; thread?: ThreadId; connected?: boolean } = {},
  ) =>
    answerTeamSetupProposal({
      registry,
      stateAtom,
      proposal,
      action,
      isConnected: now.connected ?? true,
      view: buildTeamSetupProposalView(proposal, {
        currentThreadId: now.thread ?? chat,
        canAccept: now.access ?? true,
        botsEnabled: now.bots ?? true,
      }),
      send: async (input) => {
        sent.push(input);
        return reply as AsyncResult.Success<void, unknown>;
      },
    });

  for (const action of ["accept", "decline"] as const) {
    expect(await press(action, { access: false })).toBe(false);
    expect(await press(action, { thread: ThreadId.make("fork") })).toBe(false);
    expect(await press(action, { connected: false })).toBe(false);
  }
  expect(await press("accept", { bots: false })).toBe(false);
  expect(sent).toEqual([]);

  // Turning Bots off closes accepting, never declining.
  await press("decline", { bots: false });
  reply = AsyncResult.fail(new WorkflowRequestError({ message: "Review it again." }));
  await press("accept");
  const answer = {
    originatingThreadId: chat,
    projectId: "project",
    proposalId: "p1",
    expectedRevision: "rev-1",
  };
  expect(sent).toEqual([
    { ...answer, action: "decline" },
    { ...answer, action: "accept" },
  ]);
  expect(registry.get(stateAtom)).toEqual({ submitting: false, error: "Review it again." });
});
