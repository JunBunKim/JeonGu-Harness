// Finish line Items 2 and 3 in the browser: the Question Dialog shows the server's review status
// and stays answerable; the proposal card locks plain Approve unless the server's gate is green.
import {
  EnvironmentId,
  type OrchestrationV2ProposalCard,
  type OrchestrationV2ReviewStatus,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { ProposalCard, ProposalCardView, type ProposalCardServer } from "./ProposalCard";

// The live card calls the server; these stand in for its two commands and let it answer.
const commands = { refresh: vi.fn(), answer: vi.fn() };
const allowed = Atom.make(true);
const server: ProposalCardServer = {
  refresh: {
    label: "refresh proposal card",
    run: (_registry, input) => Effect.promise(() => commands.refresh(input)),
  },
  answer: {
    label: "answer proposal card",
    run: (_registry, input) => Effect.promise(() => commands.answer(input)),
  },
  canAnswer: () => allowed,
};

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt = (reviewStatus?: OrchestrationV2ReviewStatus): PendingUserInput => ({
  requestId: RuntimeRequestId.make("question"),
  createdAt: "2026-12-10T18:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "q",
      header: "Approve?",
      question: "Reviewed & accepted by Claude. VERDICT: ACCEPT",
      options: [{ label: "Ship it", description: "GATE_STAMP: READY" }],
      multiSelect: false,
    },
  ],
  ...(reviewStatus === undefined ? {} : { reviewStatus }),
});

const status = (state: string, families: Array<string> = [], ids: Array<string> = []) => ({
  state,
  families,
  reviewThreadIds: ids,
  checkedAt: "2026-12-10T18:00:00.000Z",
});

const panel = (input: PendingUserInput, onToggleOption = vi.fn(() => true)) => (
  <ComposerPendingUserInputPanel
    pendingUserInputs={[input]}
    cwd={undefined}
    threadRef={threadRef}
    respondingRequestIds={[]}
    answers={{}}
    questionIndex={0}
    onToggleOption={onToggleOption}
    onAdvance={vi.fn()}
    onDismiss={vi.fn()}
  />
);

describe("Question Dialog review badge", () => {
  it.each([
    ["none", [], "No cross-family review this turn"],
    ["running", [], "Cross-family review running"],
    ["accepted", ["gemini"], "Cross-family review accepted this turn (Gemini)"],
    ["changes_pending", [], "Cross-family review: changes pending"],
    ["rejected", [], "Cross-family review: rejected"],
    ["missing_verdict", [], "Cross-family review ended without verdict"],
    ["same_family_only", [], "Same-family review only this turn"],
    ["unavailable", [], "Unreviewed: review database unavailable"],
  ] as const)(
    "2: %s shows its label and the dialog stays answerable",
    async (state, families, label) => {
      const onToggleOption = vi.fn(() => true);
      await using screen = await render(
        panel(
          prompt(status(state, [...families], ["thread:delegated-task:review"])),
          onToggleOption,
        ),
      );
      await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
      expect(screen.container.querySelector(`[data-review-status="${state}"]`)).not.toBeNull();
      expect(screen.container.querySelector("[data-review-links]")).not.toBeNull();
      await screen.getByRole("button", { name: /Ship it/ }).click();
      expect(onToggleOption).toHaveBeenCalledWith("q", "Ship it");
    },
  );

  it("2e: typed claims in the dialog do not raise a missing status", async () => {
    await using screen = await render(panel(prompt()));
    await expect.element(screen.getByText("Review status not recorded")).toBeVisible();
    expect(screen.container.querySelector('[data-review-status="accepted"]')).toBeNull();
  });
});

const card = (
  code: string,
  ok: boolean,
  extra: Partial<OrchestrationV2ProposalCard> = {},
): OrchestrationV2ProposalCard => ({
  cardId: "card-1",
  title: "Wire the gate",
  draftPath: "C:/project/reports/draft.md",
  sha256: "0123456789abcdef".repeat(4),
  body: "# Wire the gate\n\n## Summary\n- You want: proposals reviewed first.",
  gate: {
    code,
    ok,
    line: `${code} line`,
    families: code === "READY" ? ["gemini"] : [],
    reviewThreadIds: ["thread:delegated-task:review"],
    checkedAt: "2026-12-10T18:00:00.000Z",
  },
  decision: "pending",
  ...extra,
});

const view = (value: OrchestrationV2ProposalCard, onAnswer = vi.fn()) => (
  <ProposalCardView
    card={value}
    threadRef={threadRef}
    canAnswer
    submitting={false}
    error={null}
    onAnswer={onAnswer}
  />
);

describe("Proposal card", () => {
  it.each([
    ["NO_REVIEW", "Unreviewed"],
    ["SAME_FAMILY", "Same-family only"],
    ["REVIEW_RUNNING", "Review running"],
    ["CHANGES_NEED_CONFIRMATION", "Changes pending"],
    ["REVIEW_REJECTED", "Rejected"],
    ["MISSING_VERDICT_LINE", "Review failed / missing verdict"],
  ] as const)(
    "3a: %s locks Approve with no unreviewed bypass and keeps Request changes usable",
    async (code, label) => {
      const onAnswer = vi.fn();
      await using screen = await render(view(card(code, false), onAnswer));
      await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Approve", exact: true }))
        .toBeDisabled();
      await expect
        .element(screen.getByRole("button", { name: /Approve without/i }))
        .not.toBeInTheDocument();
      expect(screen.container.querySelector("[data-proposal-approve-unreviewed]")).toBeNull();
      expect(screen.container.querySelector("[data-proposal-confirm-unreviewed]")).toBeNull();
      await screen.getByRole("button", { name: "Request changes" }).click();
      expect(onAnswer).toHaveBeenCalledWith("request_changes");
    },
  );

  it("3e: an accepted review enables Approve and names the family, hash and review link", async () => {
    const onAnswer = vi.fn();
    await using screen = await render(view(card("READY", true), onAnswer));
    await expect.element(screen.getByText("Reviewed & accepted by Gemini")).toBeVisible();
    await expect.element(screen.getByText("sha256=0123456789ab")).toBeVisible();
    expect(screen.container.querySelector("[data-review-links]")).not.toBeNull();
    expect(screen.container.querySelector("[data-proposal-approve-unreviewed]")).toBeNull();
    await screen.getByRole("button", { name: "Approve", exact: true }).click();
    expect(onAnswer).toHaveBeenCalledWith("approve");
    await screen.getByRole("button", { name: "Request changes" }).click();
    expect(onAnswer).toHaveBeenCalledWith("request_changes");
  });

  it("3e: a two-round split is amber and approvable", async () => {
    await using screen = await render(view(card("SPLIT", true)));
    await expect.element(screen.getByText("Disputed (2 rounds)")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Approve", exact: true }))
      .toBeEnabled();
  });

  it("an answered card shows its answer and no buttons", async () => {
    await using screen = await render(
      view(card("NO_REVIEW", false, { decision: "approved", approvedWithoutAcceptedReview: true })),
    );
    await expect.element(screen.getByText(/Approved without accepted review/)).toBeVisible();
    expect(screen.container.querySelector("[data-proposal-approve]")).toBeNull();
  });
});

// Finish line 3b: a `Review running` card updates to its resolved status on refresh/poll.
describe("Proposal card refresh", () => {
  const live = (value: OrchestrationV2ProposalCard) => (
    <ProposalCard
      environmentId={threadRef.environmentId}
      item={{
        id: TurnItemId.make("proposal-card:card-1"),
        threadId: threadRef.threadId,
        proposalCard: value,
      }}
      visibility="local"
      server={server}
    />
  );
  const refreshCall = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, turnItemId: "proposal-card:card-1" },
  };
  const reset = () => {
    commands.refresh.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    commands.answer.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  };

  it("3b: a pending Review running card asks the server to re-check until the gate changes", async () => {
    reset();
    using _timers = fakeTimers();
    await using screen = await render(live(card("REVIEW_RUNNING", false)));
    await vi.waitFor(() => expect(commands.refresh).toHaveBeenCalledTimes(1));
    expect(commands.refresh).toHaveBeenCalledWith(refreshCall);
    await act(() => vi.advanceTimersByTime(5_000));
    expect(commands.refresh).toHaveBeenCalledTimes(2);
    // The recorded notice comes back through the feed with the resolved gate.
    await screen.rerender(live(card("READY", true)));
    await act(() => vi.advanceTimersByTime(20_000));
    expect(commands.refresh).toHaveBeenCalledTimes(2);
    expect(commands.answer).not.toHaveBeenCalled();
  });

  it.each([
    ["a resolved gate", card("READY", true)],
    ["an unreviewed gate", card("NO_REVIEW", false)],
    ["a decided card", card("REVIEW_RUNNING", false, { decision: "changes_requested" })],
  ] as const)("3b: %s is not polled", async (_name, value) => {
    reset();
    using _timers = fakeTimers();
    await using _screen = await render(live(value));
    await act(() => vi.advanceTimersByTime(20_000));
    expect(commands.refresh).not.toHaveBeenCalled();
  });

  it("3b: unmounting stops the poll", async () => {
    reset();
    using _timers = fakeTimers();
    const screen = await render(live(card("REVIEW_RUNNING", false)));
    await vi.waitFor(() => expect(commands.refresh).toHaveBeenCalledTimes(1));
    await screen[Symbol.asyncDispose]();
    vi.advanceTimersByTime(20_000);
    expect(commands.refresh).toHaveBeenCalledTimes(1);
  });

  it("answers a READY card without allowUnreviewed and keeps Request changes usable when locked", async () => {
    reset();
    await using screen = await render(live(card("READY", true)));
    await screen.getByRole("button", { name: "Approve", exact: true }).click();
    await vi.waitFor(() => expect(commands.answer).toHaveBeenCalledTimes(1));
    expect(commands.answer).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        turnItemId: "proposal-card:card-1",
        answer: "approve",
      },
    });
    await screen.rerender(live(card("NO_REVIEW", false)));
    await expect
      .element(screen.getByRole("button", { name: "Approve", exact: true }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: /Approve without/i }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
    await screen.getByRole("button", { name: "Request changes" }).click();
    await vi.waitFor(() => expect(commands.answer).toHaveBeenCalledTimes(2));
    expect(commands.answer).toHaveBeenLastCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        turnItemId: "proposal-card:card-1",
        answer: "request_changes",
      },
    });
  });
});
