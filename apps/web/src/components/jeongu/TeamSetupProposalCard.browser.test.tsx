import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BotTeamSettings,
  type TeamSetupProposal,
  WorkflowRequestError,
} from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { TeamSetupProposalCard, type TeamSetupProposalServer } from "./TeamSetupProposalCard";

const environmentId = EnvironmentId.make("laptop");
const setupChat = ThreadId.make("setup-chat");
const settings: BotTeamSettings = {
  version: 1,
  coordinator: { preset: "default" },
  makers: [{ id: "writer", name: "Writer", job: "Draft copy", writeRoots: ["drafts"] }],
  check: { mode: "scoped_copy", command: "node", args: ["check.mjs"], files: ["check.mjs"] },
  reviewer: { enabled: false },
};
const proposal: TeamSetupProposal = {
  proposalId: "p1",
  originatingThreadId: setupChat,
  projectId: ProjectId.make("project"),
  summary: "One writer who drafts posts",
  beforeSettings: settings,
  proposedSettings: { ...settings, check: { ...settings.check, mode: "direct_draft" } },
  enforcementBadges: [
    { botId: "writer", name: "Writer", tier: "host_enforced", label: "Host-enforced", detail: "" },
  ],
  directDraftWarning: "A bad draft can pass.",
  checkFiles: [{ path: "check.mjs", sha256: "0123456789abcdef".repeat(4) }],
  expectedRevision: "rev-1",
  status: "pending",
};

function setup(options: { canAnswer?: boolean; botsEnabled?: boolean } = {}) {
  const answer = vi.fn();
  const canAnswer = Atom.make(options.canAnswer ?? true);
  const live = Atom.make({ botsEnabled: options.botsEnabled ?? true });
  const server: TeamSetupProposalServer = {
    answer: { label: "answer", run: (_registry, target) => answer(target) },
    canAnswer: () => canAnswer,
    settings: () => live,
  };
  const card = (thread = setupChat, value = proposal) => (
    <TeamSetupProposalCard
      environmentId={environmentId}
      currentThreadId={thread}
      proposal={value}
      server={server}
    />
  );
  return { answer, card };
}

it("shows what accepting saves, and sends the revision that was on screen", async () => {
  const { answer, card } = setup();
  answer.mockReturnValueOnce(Effect.succeed({ status: "accepted" }));
  await using screen = await render(card());
  for (const text of [
    "One writer who drafts posts",
    "Check runs: In a temporary copy of the project → In your project folder, only told where the draft is",
    "Host-enforced",
    "A bad draft can pass.",
    "check.mjs · 0123456789ab",
  ])
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
  const accept = screen.getByRole("button", { name: "Accept & Save" });
  await accept.click();
  expect(answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      originatingThreadId: setupChat,
      projectId: "project",
      proposalId: "p1",
      action: "accept",
      expectedRevision: "rev-1",
    },
  });
  await expect.element(screen.getByText("Accepted & saved")).toBeVisible();
  await expect.element(accept).toBeDisabled();
});

it("keeps the proposal open and says why when the server refuses an answer", async () => {
  const { answer, card } = setup({ botsEnabled: false });
  answer.mockReturnValueOnce(
    Effect.fail(new WorkflowRequestError({ message: "Review it again." })),
  );
  await using screen = await render(card());
  await expect.element(screen.getByRole("button", { name: "Accept & Save" })).toBeDisabled();
  await expect.element(screen.getByText(/^Bots are off/)).toBeVisible();
  const decline = screen.getByRole("button", { name: "Decline" });
  await decline.click();
  expect(answer.mock.calls[0]![0].input.action).toBe("decline");
  await expect.element(screen.getByRole("alert").getByText("Review it again.")).toBeVisible();
  await expect.element(decline).toBeEnabled();
});

it.each([
  ["a fork", { thread: ThreadId.make("fork") }, /original chat/],
  ["a session without permission", { canAnswer: false }, /don't have permission/],
  ["a settled proposal", { status: "superseded" as const }, /newer proposal replaced it/],
])("lets nobody answer from %s", async (_name, options, reason) => {
  const { thread, status, ...session } = {
    thread: setupChat,
    status: "pending" as const,
    ...options,
  };
  const { card } = setup(session);
  await using screen = await render(card(thread, { ...proposal, status }));
  await expect.element(screen.getByText(reason)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Accept & Save" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
});
