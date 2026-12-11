// Finish line Items 2 and 3 in the browser: the Question Dialog shows the server's review status
// and stays answerable; the proposal card locks plain Approve unless the server's gate is green.
import {
  EnvironmentId,
  type OrchestrationV2ProposalCard,
  type OrchestrationV2ReviewStatus,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { ProposalCardView } from "./ProposalCard";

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
    "3a: %s locks Approve and needs an explicit second confirmation",
    async (code, label) => {
      const onAnswer = vi.fn();
      await using screen = await render(view(card(code, false), onAnswer));
      await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Approve", exact: true }))
        .toBeDisabled();
      await screen.getByRole("button", { name: "Approve without accepted review" }).click();
      expect(onAnswer).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Confirm" }).click();
      expect(onAnswer).toHaveBeenCalledWith("approve", true);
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
    expect(onAnswer).toHaveBeenCalledWith("approve", false);
    await screen.getByRole("button", { name: "Request changes" }).click();
    expect(onAnswer).toHaveBeenCalledWith("request_changes", false);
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
