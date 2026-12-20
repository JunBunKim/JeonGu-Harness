import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  ThreadId,
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  composerTargetKey,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { render } from "../../../test/render";
import { makeBotsReviewDraftId } from "./ReviewFilePanel";
import { WorkflowInbox } from "./WorkflowInbox";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (runId: string, title: string): WorkflowRun => ({
  runId,
  workflow: "issue-triage",
  version: 1,
  title,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
});
const question = (runId: string, minute: number): WorkflowQuestion => ({
  runId,
  name: "triage",
  request: { title: `${runId}: bug or intended?`, choices: ["Bug", "Intended"] },
  askedAt: at(minute),
  thread: null,
});

const state = vi.hoisted(() => ({
  live: { query: "live" },
  snapshot: { workflows: [], runs: [], questions: [] } as {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<unknown>;
    questions: ReadonlyArray<unknown>;
  },
  /** Runs the list leaves out, as the server reads one on its own. */
  unlisted: {} as Record<string, { run: unknown; questions: ReadonlyArray<unknown> }>,
  /** Set when reading a run on its own fails other than with the server's answer. */
  lookupError: null as string | null,
  commands: [] as Array<unknown>,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  // What the live subscription says once an answer lands.
  onAnswer: null as (() => void) | null,
  // Holds the answer's reply until it settles, as on a slow connection.
  reply: null as Promise<void> | null,
}));
const canOperate = Atom.make(true);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canOperate,
      },
      rehashWorkflowQuestion: {
        ...actual.serverEnvironment.rehashWorkflowQuestion,
        permissionAtom: () => canOperate,
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({ data, error: null, isPending: false, refresh: vi.fn() });
    if (request === null) return answered(null);
    if (request === state.live) return answered(state.snapshot);
    const runId = (request as { runId?: string }).runId ?? "";
    if (state.snapshot.runs.some((listed) => (listed as { runId?: string }).runId === runId)) {
      return answered({ run: null, steps: [], references: state.references[runId] ?? [] });
    }
    // A run the list leaves out is read on its own; the server has no run a stale link names.
    const unlisted = state.unlisted[runId];
    if (unlisted !== undefined) {
      return answered({ ...unlisted, steps: [], references: state.references[runId] ?? [] });
    }
    const message = `Workflow run ${runId} was not found.`;
    return {
      data: null,
      error: state.lookupError ?? message,
      failure:
        state.lookupError === null ? new WorkflowRequestError({ message }) : new Error("offline"),
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: Record<string, unknown> }) => {
    state.commands.push(value.input);
    const isRehash = !("choice" in value.input);
    if (state.fail === null && !isRehash) state.onAnswer?.();
    const result =
      state.fail === null
        ? AsyncResult.success(isRehash ? { revisionHash: "rehashed-v2" } : undefined)
        : AsyncResult.failure(Cause.fail({ problem: state.fail }));
    return (state.reply ?? Promise.resolve()).then(() => result);
  }) as never,
}));
// Doubles for the Issues and Pull requests pages' own views: no tracker is read or written.
vi.mock("../issue/IssueDetailPanel", () => ({
  IssueDetailPanel: ({ reference }: { readonly reference: { scope: string; key: string } }) => (
    <div>
      <p>{`Issue view ${reference.scope}#${reference.key}`}</p>
      <button type="button">Close issue</button>
    </div>
  ),
}));
vi.mock("../pullRequest/PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: ({
    reference,
  }: {
    readonly reference: { repository: string; number: number };
  }) => (
    <div>
      <p>{`Pull request view ${reference.repository}#${reference.number}`}</p>
      {/* The real view keeps its composer mounted as a non-modal popup. */}
      <div role="dialog" aria-label="Pull request composer" />
    </div>
  ),
}));
vi.mock("./WorkflowThreadPane", () => ({
  default: () => null,
  WorkflowThreadTabLabel: () => "Agent",
  useOpenThreadPage: () => vi.fn(),
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId | null) =>
    id === environmentId ? { environmentId, label: "Laptop" } : null) as never,
}));
// The run detail is the Runs view's own; here only where it shows and how it comes back matters.
vi.mock(import("./WorkflowRunFeed"), async (original) => ({
  ...(await original()),
  WorkflowRunFeed: (({
    node,
    onDecide,
    context,
    referencesAfter,
  }: {
    readonly node: { readonly run: { readonly title: string } };
    readonly onDecide?: () => void;
    readonly context?: React.ReactNode;
    readonly referencesAfter?: React.ReactNode;
  }) => (
    <div>
      {context}
      <p>{`Run detail ${node.run.title}`}</p>
      {referencesAfter}
      <button type="button" onClick={() => onDecide?.()}>
        Go to decision
      </button>
    </div>
  )) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));
vi.mock("../files/FilePreviewPanel", () => ({
  default: ({
    relativePath: f,
    onPendingChange: chg,
  }: {
    relativePath: string | null;
    onPendingChange: (p: string, on: boolean) => void;
  }) => (
    <>
      <output>{f ?? ""}</output>
      <textarea aria-label="Edit file" onChange={() => f && chg(f, true)} />
      <button type="button" onClick={() => f && chg(f, false)}>
        Save file
      </button>
    </>
  ),
}));

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const selectedRow = () => document.querySelector("[role=option][aria-selected=true]")?.textContent;

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  state.unlisted = {};
  state.lookupError = null;
  state.commands = [];
  state.fail = null;
  state.references = {};
  state.onAnswer = null;
  state.reply = null;
}

describe("WorkflowInbox", () => {
  it("answers only on confirm, stays put on failure, advances on success, and ends clear", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    state.commands = [];
    state.fail = "This question is no longer open";
    await using screen = await render(
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={null}
        runOpen={false}
        onOpenRunDetail={vi.fn()}
        onCloseRunDetail={vi.fn()}
        onOpenRun={vi.fn()}
        shownTab={null}
        onOpenReference={vi.fn()}
        onCloseLinked={vi.fn()}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();

    // A number arms the choice; nothing is sent until Enter.
    await userEvent.keyboard("1");
    expect(state.commands).toEqual([]);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("This question is no longer open", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");

    state.fail = null;
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    // The answered row keeps its place, showing what was said.
    expect(document.querySelector("[role=option]")?.textContent).toContain("Bug");

    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Queue clear.")).toBeVisible();
    expect(state.commands).toEqual([
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "b", name: "triage", choice: "Intended" },
    ]);
  });

  it("falls back to Markdown when data.decision is malformed or missing", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("d1", "Decision fallback")],
      questions: [
        {
          runId: "d1",
          name: "decision-1",
          askedAt: "2026-12-10T20:00:00.000Z",
          thread: null,
          request: {
            title: "Malformed decision card",
            choices: ["Hold"],
            data: {
              body: "Fallback markdown body text",
              decision: { version: 99, broken: true },
            },
          },
        },
      ],
    };
    await using screen = await render(
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={null}
        runOpen={false}
        onOpenRunDetail={vi.fn()}
        onCloseRunDetail={vi.fn()}
        onOpenRun={vi.fn()}
        shownTab={null}
        onOpenReference={vi.fn()}
        onCloseLinked={vi.fn()}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("Fallback markdown body text")).toBeVisible();
    expect(document.querySelector('[data-decision-card="true"]')).toBeNull();
  });

  it("scopes draft notes by askedAt and retargets on REVISION_MISMATCH without auto-submitting", async () => {
    setup();
    await using _ = await desktop();
    const askRevision = (minute: number, revisionHash: string): WorkflowQuestion => ({
      runId: "rev-run",
      name: "review",
      askedAt: at(minute),
      thread: null,
      request: {
        title: `Review ${revisionHash}`,
        choices: ["Approve", "Revise"],
        revisionHash,
      },
    });
    const renderInbox = () => (
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={null}
        runOpen={false}
        onOpenRunDetail={vi.fn()}
        onCloseRunDetail={vi.fn()}
        onOpenRun={vi.fn()}
        shownTab={null}
        onOpenReference={vi.fn()}
        onCloseLinked={vi.fn()}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />
    );
    state.snapshot = {
      workflows: [],
      runs: [run("rev-run", "Draft carousel")],
      questions: [askRevision(1, "rev-1")],
    };
    state.fail = 'REVISION_MISMATCH: "review" expects rev-2, got rev-1.';
    await using screen = await render(renderInbox());
    const reasonBox = screen.getByRole("textbox", { name: "Reason for Review rev-1" });
    await expect.element(reasonBox).toBeVisible();
    await userEvent.type(reasonBox, "Check slide 3 lighting");

    // Submit against stale rev-1 triggers REVISION_MISMATCH.
    await screen.getByRole("button", { name: /Approve/ }).click();
    await expect.element(screen.getByRole("button", { name: "Retarget" })).toBeVisible();
    expect(state.commands).toEqual([
      {
        runId: "rev-run",
        name: "review",
        choice: "Approve",
        reason: "Check slide 3 lighting",
        revisionHash: "rev-1",
      },
    ]);

    // Clicking Retarget before the latest revision arrives keeps the mismatch bar open and never submits.
    await screen.getByRole("button", { name: "Retarget" }).click();
    await expect.element(screen.getByRole("button", { name: "Retarget" })).toBeVisible();
    expect(state.commands).toHaveLength(1);

    // Server pushes the new asking (new askedAt + rev-2): old draft must not leak into rev-2.
    state.snapshot = {
      workflows: [],
      runs: [run("rev-run", "Draft carousel")],
      questions: [askRevision(2, "rev-2")],
    };
    await screen.rerender(renderInbox());
    const latestReasonBox = screen.getByRole("textbox", { name: "Reason for Review rev-2" });
    await expect.element(latestReasonBox).toHaveValue("");

    // Arm choice 1 (Approve), then click Retarget: copies ONLY the draft note and clears armed choice.
    await userEvent.keyboard("1");
    await expect.element(screen.getByText("Answer Approve? Press", { exact: false })).toBeVisible();

    await screen.getByRole("button", { name: "Retarget" }).click();
    await expect.element(latestReasonBox).toHaveValue("Check slide 3 lighting");
    expect(document.querySelector('[data-revision-mismatch-bar="true"]')).toBeNull();
    await expect
      .element(screen.getByText("Answer Approve? Press", { exact: false }))
      .not.toBeInTheDocument();
    // Never auto-submits Approve or any other choice against unseen content.
    expect(state.commands).toHaveLength(1);

    // Explicit user submission now targets rev-2 with the retargeted draft note.
    state.fail = null;
    await screen.getByRole("button", { name: /Revise/ }).click();
    expect(state.commands).toEqual([
      {
        runId: "rev-run",
        name: "review",
        choice: "Approve",
        reason: "Check slide 3 lighting",
        revisionHash: "rev-1",
      },
      {
        runId: "rev-run",
        name: "review",
        choice: "Revise",
        reason: "Check slide 3 lighting",
        revisionHash: "rev-2",
      },
    ]);
  });

  it("isolates ReviewCard preview per same-project question, keeps excerpts session-only, blocks behind sheet, and guards pending edits", async () => {
    setup();
    await using _ = await desktop();
    const [a, b] = [".jeongu/bot-staging/r1/a.md", ".jeongu/bot-staging/r2/b.md"];
    const mkQ = (id: string, path: string, ex?: boolean) => ({
      ...question(id, ex ? 3 : 4),
      name: "review",
      request: {
        title: ex ? "Approve carousel" : "Other",
        choices: ex ? ["Approve", "Revise"] : ["Approve"],
        ...(ex ? { choiceDetails: [{ value: "Revise", approves: false }] } : {}),
        revisionHash: ex ? "rev-1" : "rev-o",
        data: {
          review: {
            version: 1,
            projectRoot: "C:/workspace/demo",
            summary: "Ready.",
            items: [
              { id: "c1", path, label: "Caption", status: "changed" },
              ...(ex
                ? [{ id: "c2", path: "../outside.md", label: "Unsafe", status: "unchanged" }]
                : []),
            ],
            checks: [
              {
                label: "Copy",
                status: "fail",
                provenance: "blind_critic",
                detail: "Trim",
                targetItemId: "c1",
              },
            ],
          },
        },
      },
    });
    state.snapshot = {
      workflows: [],
      runs: [run("bot-rev", "Carousel"), run("other-rev", "Other")],
      questions: [mkQ("bot-rev", a, true), mkQ("other-rev", b)],
    };
    const cds = useComposerDraftStore;
    const dA = makeBotsReviewDraftId(environmentId, "bot-rev:review");
    const real = { environmentId, threadId: ThreadId.make("real-1") };
    cds.getState().setPrompt(dA, "quote");
    cds.getState().setPrompt(real, "keep");
    const kept = partializeComposerDraftStoreState(cds.getState()).draftsByThreadKey;
    expect([kept[dA], kept[composerTargetKey(real)]?.prompt]).toEqual([undefined, "keep"]);
    const n = vi.fn();
    await using screen = await render(
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={null}
        runOpen={false}
        shownTab={null}
        onOpenRunDetail={n}
        onCloseRunDetail={n}
        onOpenRun={n}
        onOpenReference={n}
        onCloseLinked={n}
        onOpenThread={n}
        onOpenDefinitions={n}
      />,
    );
    const btn = (name: string | RegExp, exact = false) =>
      screen.getByRole("button", { name, exact });
    const out = (text: string) => screen.getByRole("status").filter({ hasText: text });
    for (const t of ["Blind critic", "Unsafe path"])
      await expect.element(screen.getByText(t)).toBeVisible();
    expect(btn("../outside.md").query()).toBeNull();
    await btn(a).click();
    await expect.element(out(a)).toBeVisible();
    await userEvent.keyboard("j");
    await expect.element(out(a)).not.toBeInTheDocument();
    await btn(b).click();
    await expect.element(out(b)).toBeVisible();
    await btn(/Close /)
      .first()
      .click();
    await expect.element(out(a)).not.toBeInTheDocument();
    await userEvent.keyboard("k");
    await btn(a).click();
    await browserPage.viewport(960, 800);
    const dlg = screen.getByRole("dialog", { name: "Review file preview" });
    await expect.element(dlg).toBeVisible();
    await userEvent.keyboard("{Tab}{Tab}{Enter}j1{Enter}");
    expect(state.commands).toEqual([]);
    await userEvent.keyboard("{Escape}");
    await expect.element(dlg).not.toBeInTheDocument();
    await browserPage.viewport(1280, 800);
    await btn(a).click();
    await btn("+ Tag in note T", true).click();
    await btn("Revise", true).first().click();
    const note = `[Caption] (${a})\nRevise (Copy · Caption): Trim`;
    const reasonBox = screen.getByRole("textbox", { name: "Reason for Approve carousel" });
    await expect.element(reasonBox).toHaveValue(note);
    await userEvent.fill(screen.getByRole("textbox", { name: "Edit file" }), "Draft");
    for (const el of [btn(/Approve/), btn("Refresh hash")]) await expect.element(el).toBeDisabled();
    await expect.element(btn(/2\s+Revise/)).toBeEnabled();
    await btn("Save file").click();
    await btn("Refresh hash").click();
    await btn(/Approve/).click();
    const req = { runId: "bot-rev", name: "review" };
    expect(state.commands).toEqual([
      req,
      { ...req, choice: "Approve", reason: note, revisionHash: "rehashed-v2" },
    ]);
    await expect.element(out(a)).not.toBeInTheDocument();
  });
});
