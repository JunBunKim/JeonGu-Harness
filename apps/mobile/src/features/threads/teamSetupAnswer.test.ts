import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TeamSetupProposal } from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { sendTeamSetupAnswer, teamSetupAnswerAtom, teamSetupCardView } from "./teamSetupAnswer";

const environmentId = EnvironmentId.make("env");
const setupChat = ThreadId.make("setup-chat");
const proposal: TeamSetupProposal = {
  proposalId: "p1",
  originatingThreadId: setupChat,
  projectId: ProjectId.make("project"),
  summary: "A writing team",
  beforeSettings: null,
  proposedSettings: {
    version: 1,
    coordinator: { preset: "default" },
    makers: [{ id: "writer", name: "Writer", job: "Draft copy", writeRoots: ["drafts"] }],
    check: { mode: "scoped_copy", command: "node", args: [], files: [] },
    reviewer: { enabled: true },
  },
  enforcementBadges: [],
  directDraftWarning: null,
  checkFiles: [],
  expectedRevision: "rev-1",
  status: "pending",
};
const here = {
  currentThreadId: setupChat,
  canAccept: true,
  botsEnabled: true,
  isConnected: true,
};
type Reply = AtomCommandResult<Pick<TeamSetupProposal, "status">, unknown>;

it("names the connection while it is down, but never on a card this chat can't answer", () => {
  const idle = { sending: null, error: null, recorded: null };
  // What a dropped connection reads as: nothing granted, nothing on.
  const offline = { ...here, canAccept: false, botsEnabled: false, isConnected: false };
  const reasons = (options: typeof here, status: TeamSetupProposal["status"] = "pending") => {
    const view = teamSetupCardView({ ...proposal, status }, idle, options);
    return [view.acceptDisabledReason, view.declineDisabledReason];
  };
  expect(reasons(here)).toEqual([null, null]);
  expect(reasons(offline)).toEqual(["Reconnect to answer.", "Reconnect to answer."]);
  const fork = { ...offline, currentThreadId: ThreadId.make("fork") };
  expect(reasons(fork)[0]).toMatch(/original chat/);
  expect(reasons(offline, "declined")[1]).toMatch(/already declined/);
});

it("sends one answer per press, shows a refusal, and closes once an answer is recorded", async () => {
  const registry = AtomRegistry.make();
  const sent: unknown[] = [];
  const answer = (reply: Promise<Reply>) =>
    sendTeamSetupAnswer(registry, environmentId, proposal, "accept", (input) => {
      sent.push(input);
      return reply;
    });
  const view = () =>
    teamSetupCardView(proposal, registry.get(teamSetupAnswerAtom(environmentId, proposal)), here);
  const refusal = Promise.withResolvers<Reply>();
  const first = answer(refusal.promise);
  await answer(refusal.promise);
  const { originatingThreadId, projectId } = proposal;
  const reviewed = { proposalId: "p1", expectedRevision: "rev-1" };
  expect(sent).toEqual([{ originatingThreadId, projectId, action: "accept", ...reviewed }]);
  refusal.resolve(AsyncResult.failure(Cause.fail(new Error("Review it again."))));
  await first;
  expect(view()).toMatchObject({ canAnswer: true, error: "Review it again." });
  await answer(Promise.resolve(AsyncResult.success({ status: "accepted" })));
  // The card itself is still the pending one the server sent before.
  expect(view()).toMatchObject({ canAnswer: false, statusLabel: "Accepted & saved", error: null });
  await answer(Promise.resolve(AsyncResult.success({ status: "accepted" })));
  expect(sent).toHaveLength(2);
  expect(view().statusLabel).toBe("Accepted & saved");
});
