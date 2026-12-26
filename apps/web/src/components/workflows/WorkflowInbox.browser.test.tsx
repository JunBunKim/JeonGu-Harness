import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { commands, page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import * as FileState from "../files/projectFilesQueryState";
import { WorkflowInbox } from "./WorkflowInbox";
import { reviewReviseRequestAtom } from "./reviewCard.logic";
import type { WorkflowPaneTab } from "./workflowPane.logic";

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
  session: "session-1" as string | null,
  lost: false,
  read: null as Promise<void> | null,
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
  rehashed: "rev-2",
  fetched: 1,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  // What the live subscription says once an answer lands.
  onAnswer: null as (() => void) | null,
  // Holds the answer's reply until it settles, as on a slow connection.
  reply: null as Promise<void> | null,
  persist: null as Promise<void> | null,
  pendingRunId: null as string | null,
}));
const canOperate = Atom.make(true);
const refreshRunAtoms = new Set<() => void>();
const runAtoms = Atom.family((runId: string) =>
  Object.assign(
    Atom.make((get) => {
      const fn = () => get.refreshSelf();
      refreshRunAtoms.add(fn);
      get.addFinalizer(() => refreshRunAtoms.delete(fn));
      if (state.snapshot.runs.some((listed) => (listed as { runId?: string }).runId === runId))
        return AsyncResult.success({
          run: null,
          steps: [],
          references: state.references[runId] ?? [],
        });
      if (runId === state.pendingRunId) return AsyncResult.initial(true);
      const unlisted = state.unlisted[runId];
      if (unlisted !== undefined)
        return AsyncResult.success({
          ...unlisted,
          steps: [],
          references: state.references[runId] ?? [],
        });
      const message = `Workflow run ${runId} was not found.`;
      return AsyncResult.failure(
        Cause.fail(
          state.lookupError === null
            ? new WorkflowRequestError({ message })
            : new Error(state.lookupError),
        ),
      );
    }),
    { runId },
  ),
);
const syncRuns = () => [...refreshRunAtoms].forEach((fn) => fn());

vi.mock(import("../../hooks/useSettings"), async (o) => {
  const a = await o();
  return {
    ...a,
    persistClientSettingsUpdate: async (u: Parameters<typeof a.persistClientSettingsUpdate>[0]) => {
      if (state.persist) await state.persist;
      return a.persistClientSettingsUpdate(u);
    },
  };
});
const refreshSessionAtoms = new Set<() => void>();
const session = Atom.make((get) => {
  const fn = () => get.refreshSelf();
  refreshSessionAtoms.add(fn);
  get.addFinalizer(() => refreshSessionAtoms.delete(fn));
  const sessionId = state.session;
  return AsyncResult.success({ authenticated: true, sessionId, scopes: ["orchestration:operate"] });
});
/** Every registry a test rendered in keeps its own copy of the session. */
const refreshSession = () => [...refreshSessionAtoms].forEach((fn) => fn());
const transport = Atom.make(AsyncResult.success(Option.some({})));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentSessionId: () => state.session,
  environmentSession: {
    ...(await original()).environmentSession,
    sessionStateAtom: () => session,
    transportSessionAtom: () => transport,
  } as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        runAtoms(target.input.runId)) as never,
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
    if (runId === state.pendingRunId)
      return { data: null, error: null, isPending: true, refresh: vi.fn() };
    const unlisted = state.unlisted[runId];
    if (unlisted !== undefined) {
      return {
        ...answered({ ...unlisted, steps: [], references: state.references[runId] ?? [] }),
        isSuccess: true,
        dataUpdatedAt: state.fetched,
      };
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
    if (!("name" in value.input)) {
      const run = state.snapshot.runs[0];
      return Promise.resolve(state.read).then(() => AsyncResult.success({ run, questions: [] }));
    }
    state.commands.push(value.input);
    const isRehash = !("choice" in value.input);
    if (state.fail === null && !isRehash) state.onAnswer?.();
    const disposition = state.read ? "already_recorded" : "recorded";
    const answer = value.input.submission && !state.lost ? { disposition } : undefined;
    const result =
      state.fail === null
        ? AsyncResult.success(isRehash ? { revisionHash: state.rehashed } : answer)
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
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id === environmentId ? "Laptop" : null) as never,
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
const silentWavUrl = (() => {
  const b = new Uint8Array(48044).fill(128, 44);
  const v = new DataView(b.buffer);
  [..."RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0@\x1f\0\0@\x1f\0\0\x01\0\x08\0data"].forEach(
    (c, i) => (b[i] = c.charCodeAt(0)),
  );
  v.setUint32(4, 48036, true);
  v.setUint32(40, 48000, true);
  return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
})();
type Fp = { environmentId: EnvironmentId; cwd: string; relativePath: string | null };
vi.mock("../files/FilePreviewPanel", () => ({
  default: ({ environmentId: e, cwd, relativePath: f }: Fp) => (
    <>
      <output>{f ?? ""}</output>
      {f?.endsWith(".mp4") && (
        <audio data-preview-media={f} src={silentWavUrl} preload="metadata" />
      )}
      <div
        ref={(el) => {
          const s = el && (el.shadowRoot ?? el.attachShadow({ mode: "open" }));
          const t =
            s?.querySelector("textarea") ?? s?.appendChild(document.createElement("textarea"));
          if (!t) return;
          t.setAttribute("aria-label", "Edit file");
          t.oninput = () => f && FileState.setProjectFileQueryData(e, cwd, f, "edited", "");
        }}
      />
      <button
        type="button"
        onClick={() => f && FileState.confirmProjectFileQueryData(e, cwd, f, "edited")}
      >
        Save
      </button>
    </>
  ),
}));

const C2 = { id: "c2", path: "../outside.md", label: "Unsafe", status: "unchanged" };
const CHK = { label: "C", status: "fail", provenance: "blind_critic", targetItemId: "c1" };
const REV = { version: 1, projectRoot: "C:/workspace/demo", summary: "Ready." };
const reviewQ = (id: string, path: string, full?: boolean, hash?: string): WorkflowQuestion => {
  const items = [{ id: "c1", path, label: "Caption", status: "changed" }, ...(full ? [C2] : [])];
  const review = { ...REV, items, checks: full ? [CHK] : [] };
  return {
    ...question(id, full ? 3 : 4),
    name: "review",
    request: {
      title: full ? "Approve carousel" : "Other",
      choices: full ? ["Approve", "Revise"] : ["Approve"],
      ...(full ? { choiceDetails: [{ value: "Revise", approves: false }] } : {}),
      revisionHash: hash ?? (full ? "rev-1" : "rev-o"),
      data: { review },
    },
  };
};

async function desktop(viewportWidth = 1280) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(viewportWidth, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const selectedRow = () => document.querySelector("[role=option][aria-selected=true]")?.textContent;

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  state.pendingRunId = null;
  state.lost = false;
  state.read = null;
  state.session = "session-1";
  state.unlisted = {};
  state.lookupError = null;
  state.commands = [];
  state.rehashed = "rev-2";
  state.fetched = 1;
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
      questions: [
        { ...question("a", 1), askingId: "a1" },
        { ...question("b", 2), askingId: "b2" },
      ],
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

    // Read before it is answered: a press right after the last answer is refused.
    using _read = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 500);
    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Queue clear.")).toBeVisible();
    const a = { askingId: "a1", submissionId: expect.any(String) };
    const b = { askingId: "b2", submissionId: expect.any(String) };
    expect(state.commands).toEqual([
      { runId: "a", name: "triage", choice: "Bug", submission: a },
      { runId: "a", name: "triage", choice: "Bug", submission: a },
      { runId: "b", name: "triage", choice: "Intended", submission: b },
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

    // A copy leaves the source note intact.
    state.snapshot = { ...state.snapshot, questions: [askRevision(1, "rev-1")] };
    await screen.rerender(renderInbox());
    await expect.element(reasonBox).toHaveValue("Check slide 3 lighting");
    state.snapshot = { ...state.snapshot, questions: [askRevision(2, "rev-2")] };
    await screen.rerender(renderInbox());

    // Explicit user submission now targets rev-2 with the retargeted draft note.
    state.fail = null;
    using _read = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 500);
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

  it("isolates ReviewCard preview, disarms on Revise/A->B->A, and guards unlisted & filtered linked runs", async () => {
    setup();
    await using _ = await desktop();
    const [a, b, c] = [
      ".jeongu/bot-staging/r1/a.md",
      ".jeongu/bot-staging/r2/b.md",
      ".jeongu/bot-staging/r3/c.md",
    ];
    state.snapshot = {
      workflows: [],
      runs: [run("bot-rev", "Carousel"), run("other-rev", "Other")],
      questions: [reviewQ("bot-rev", a, true), reviewQ("other-rev", b)],
    };
    const n = vi.fn();
    const el = (selectedRunId: string | null = null) => (
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={selectedRunId}
        runOpen={false}
        shownTab={null}
        onOpenRunDetail={n}
        onCloseRunDetail={n}
        onOpenRun={n}
        onOpenReference={n}
        onCloseLinked={n}
        onOpenThread={n}
        onOpenDefinitions={n}
      />
    );
    await using screen = await render(el());
    const out = (text: string) => screen.getByRole("status").filter({ hasText: text });
    const btn = (name: string | RegExp, exact = false) =>
      screen.getByRole("button", { name, exact });
    for (const t of ["Cross-family critic", "Unsafe path", "Enforcement unknown"])
      await expect.element(screen.getByText(t)).toBeVisible();
    expect(btn("../outside.md").query()).toBeNull();
    await btn(a).click();
    await expect.element(out(a)).toBeVisible();
    await userEvent.keyboard("j");
    await expect.element(out(a)).not.toBeInTheDocument();
    await btn(b).click();
    await expect.element(out(b)).toBeVisible();
    await btn(/Close b\.md/).click();
    await userEvent.keyboard("k");
    await btn(a).click();
    await btn("+ Tag in note T", true).click();
    await userEvent.keyboard("{Escape}1");
    await expect.element(screen.getByText("Answer Approve? Press", { exact: false })).toBeVisible();
    await btn("Revise", true).first().click();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(state.commands).toEqual([]);
    const note = `[Caption] (${a})\nRevise (C · Caption):`;
    await expect.element(screen.getByRole("textbox", { name: /Reason/ })).toHaveValue(note);
    await userEvent.type(screen.getByRole("textbox", { name: "Edit file" }), "j1{Enter}");
    expect([selectedRow()?.includes("Carousel"), state.commands]).toEqual([true, []]);
    for (const x of [btn(/Approve/), btn("Refresh hash")]) await expect.element(x).toBeDisabled();
    await expect.element(btn(/2\s+Revise/)).toBeEnabled();
    await screen.getByRole("option", { name: /^Other / }).click();
    await expect.element(btn(/Approve/)).toBeEnabled();
    await screen.getByRole("option", { name: /^Carousel / }).click();
    await btn("Save").click();
    await browserPage.viewport(960, 800);
    const dlg = screen.getByRole("dialog", { name: "Review file preview" });
    await expect.element(dlg).toBeVisible();
    await userEvent.keyboard("{Tab}{Tab}{Enter}j1{Enter}");
    expect(state.commands).toEqual([]);
    await userEvent.keyboard("{Escape}");
    await expect.element(dlg).not.toBeInTheDocument();
    await browserPage.viewport(1280, 800);
    // A -> B -> A must permanently clear armed Approve.
    await userEvent.keyboard("1");
    await expect.element(screen.getByText("Answer Approve? Press", { exact: false })).toBeVisible();
    state.snapshot = {
      ...state.snapshot,
      questions: [reviewQ("bot-rev", a, true, "rev-2"), reviewQ("other-rev", b)],
    };
    await screen.rerender(el());
    state.snapshot = {
      ...state.snapshot,
      questions: [reviewQ("bot-rev", a, true, "rev-1"), reviewQ("other-rev", b)],
    };
    await screen.rerender(el());
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toEqual([]);
    // Unlisted run renders cleanly without looping.
    state.unlisted = {
      "unlisted-1": {
        run: run("unlisted-1", "Unlisted"),
        questions: [reviewQ("unlisted-1", c, true, "rev-u1")],
      },
    };
    await screen.rerender(el("unlisted-1"));
    await expect.element(btn(c)).toBeVisible();
    // Filtered linked run: live revision update disarms; newly arrived review stays guarded by pending-file state.
    state.snapshot = {
      workflows: [],
      runs: [run("filt-1", "Alpha"), run("filt-2", "Beta")],
      questions: [reviewQ("filt-1", a, true, "rev-f1")],
    };
    await screen.rerender(el("filt-1"));
    await userEvent.type(screen.getByRole("searchbox"), "zzz");
    await screen.getByRole("heading", { name: "Alpha" }).click();
    await userEvent.keyboard("1");
    await expect.element(screen.getByText("Answer Approve? Press", { exact: false })).toBeVisible();
    state.snapshot = {
      ...state.snapshot,
      questions: [reviewQ("filt-1", a, true, "rev-f2")],
    };
    await screen.rerender(el("filt-1"));
    await expect.element(screen.getByText("Displayed rev-f2")).toBeVisible();
    await expect
      .element(screen.getByText("Answer Approve? Press", { exact: false }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toEqual([]);
    FileState.setProjectFileQueryData(environmentId, "C:/workspace/demo", b, "dirty", "");
    await screen.rerender(el("filt-2"));
    state.snapshot = {
      ...state.snapshot,
      questions: [reviewQ("filt-1", a, true, "rev-f2"), reviewQ("filt-2", b, true, "rev-f2b")],
    };
    await screen.rerender(el("filt-2"));
    await expect.element(btn(/Approve/)).toBeDisabled();
    FileState.confirmProjectFileQueryData(environmentId, "C:/workspace/demo", b, "dirty");
  });

  it("adds a check picked in the Bots panel to that review's note, never to its replacement", async () => {
    setup();
    await using _ = await desktop();
    const review = reviewQ("revise-run", "a.md", true);
    const items = [{ id: "c1", label: "Caption" }];
    const n = vi.fn();
    const open = (label: string) => {
      const check = { label, targetItemId: "c1" };
      const request = { environmentId, question: review, check, items };
      appAtomRegistry.set(reviewReviseRequestAtom, request);
      return render(
        <RegistryContext value={appAtomRegistry}>
          <WorkflowInbox
            environmentId={environmentId}
            scope="needs-you"
            selectedRunId="revise-run"
            runOpen={false}
            shownTab={null}
            onOpenRunDetail={n}
            onCloseRunDetail={n}
            onOpenRun={n}
            onOpenReference={n}
            onCloseLinked={n}
            onOpenThread={n}
            onOpenDefinitions={n}
          />
        </RegistryContext>,
      );
    };
    const runs = [run("revise-run", "Carousel")];
    // The run's first question is another one.
    state.snapshot = { workflows: [], runs, questions: [question("revise-run", 1), review] };
    const note = browserPage.getByRole("textbox", { name: "Reason for Approve carousel" });
    {
      await using _screen = await open("C");
      await expect.element(note).toHaveValue("Revise (C · Caption):");
      await userEvent.type(note, " keep the blue");
    }
    const both = "Revise (C · Caption): keep the blue\nRevise (D · Caption):";
    {
      await using _screen = await open("D");
      await expect.element(note).toHaveValue(both);
    }
    state.snapshot = {
      workflows: [],
      runs,
      questions: [reviewQ("revise-run", "a.md", true, "rev-2")],
    };
    await using screen = await open("E");
    await expect.element(screen.getByText(/has closed or changed/)).toBeVisible();
    await expect.element(note).toHaveValue("");
    expect(state.commands).toEqual([]);
  });

  it("composes Before/After compare, shared-path item identity, and marker seek rail in ReviewItemPreview", async () => {
    setup();
    await using _ = await desktop();
    const [after, b1, b2, bad] = [
      ".jeongu/bot-staging/r5/after.mp4",
      "drafts/before.mp4",
      "drafts/before-v2.mp4",
      ".jeongu/bot-staging/r5/bad.md",
    ];
    const mk = (id: string, path: string, before: string, marks?: unknown[]) => ({
      id,
      path,
      before,
      label: id,
      status: "changed",
      ...(marks ? { marks } : {}),
    });
    const items = [
      mk("m1", after, b1, [
        { at: "0:04", label: "Jump cut", severity: "warn" },
        { frame: 45, label: "Frame beat", severity: "info" },
      ]),
      mk("", after, b2, [{ at: "0:02", label: "Audio pop", severity: "fail" }]),
      mk("m4", `./${after}`, b1, [{ at: "0:01", label: "Dot alias", severity: "info" }]),
      mk("m2", bad, "../secret.txt"),
    ];
    const q = reviewQ("prev-1", after, false, "rev-p1");
    state.snapshot = {
      workflows: [],
      runs: [run("prev-1", "Preview test"), run("prev-2", "Second test")],
      questions: [
        { ...q, request: { ...(q.request as object), data: { review: { ...REV, items } } } },
        reviewQ("prev-2", "other.md"),
      ],
    };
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
    const btn = (name: string | RegExp, exact?: boolean) =>
      screen.getByRole("button", { name, ...(exact ? { exact } : {}) });
    const mediaOf = (rel: string) =>
      document.querySelector<HTMLMediaElement>(`audio[data-preview-media="${rel}"]`);
    const pBtns = (rel: string) =>
      document.querySelectorAll<HTMLButtonElement>(`button[data-review-path="${rel}"]`);
    pBtns(after)[0]!.click();
    await btn(/Jump cut/).click();
    await expect.element(btn(/Jump cut/)).toHaveAttribute("aria-pressed", "true");
    await expect.element(btn(/Frame beat/)).toBeDisabled();
    await vi.waitFor(() => expect(mediaOf(after)?.currentTime).toBeCloseTo(4, 1));
    await btn("Before / After").click();
    await vi.waitFor(() => expect(mediaOf(b1)?.currentTime).toBeCloseTo(4, 1));
    const afterEl = mediaOf(after)!;
    afterEl.currentTime = 0;
    afterEl.dispatchEvent(new Event("loadedmetadata"));
    await vi.waitFor(() => expect(afterEl.currentTime).toBeCloseTo(4, 1));
    FileState.setProjectFileQueryData(environmentId, "C:/workspace/demo", b1, "dirty", "");
    await expect.element(btn(/Approve/)).toBeDisabled();
    FileState.confirmProjectFileQueryData(environmentId, "C:/workspace/demo", b1, "dirty");
    await expect.element(btn(/Approve/)).toBeEnabled();
    pBtns(after)[1]!.click();
    await expect.element(screen.getByText(`Before: ${b2}`)).toBeVisible();
    await expect.element(btn(/Audio pop/)).toHaveAttribute("aria-pressed", "false");
    expect(mediaOf(b1)).toBeNull();
    await btn(/Audio pop/).click();
    await vi.waitFor(() => expect(mediaOf(after)?.currentTime).toBeCloseTo(2, 1));
    pBtns(`./${after}`)[0]!.click();
    await expect.element(btn(/Dot alias/)).toBeVisible();
    await screen.getByRole("option", { name: /Second test/ }).click();
    await btn("other.md").click();
    await screen.getByRole("option", { name: /Preview test/ }).click();
    await btn(bad).click();
    await expect.element(screen.getByText("Unsafe before path")).toBeVisible();
    expect(btn("Before / After").query()).toBeNull();
    await btn("after.mp4", true).first().click();
    await expect.element(screen.getByText(`Before: ${b2}`)).toBeVisible();
    await expect.element(btn(/Audio pop/)).toBeVisible();
  });

  const mkSnHarness = () => {
    const n = vi.fn();
    return function Harness(p: {
      id: string | null;
      scope?: "needs-you" | "all";
      workspaceRoot?: string;
      initTab?: WorkflowPaneTab | null;
      tick?: number;
    }) {
      const [tab, setTab] = useState<WorkflowPaneTab | null>(p.initTab ?? null);
      const [runOpen, setRunOpen] = useState(false);
      return (
        <WorkflowInbox
          environmentId={environmentId}
          scope={p.scope ?? "needs-you"}
          {...(p.workspaceRoot && { workspaceRoot: p.workspaceRoot })}
          runOpen={runOpen}
          onOpenRunDetail={() => setRunOpen(true)}
          onCloseRunDetail={() => setRunOpen(false)}
          onOpenRun={() => n(p.tick)}
          onOpenReference={n}
          onOpenThread={n}
          onOpenDefinitions={n}
          selectedRunId={p.id}
          shownTab={tab}
          onCloseLinked={() => setTab(null)}
        />
      );
    };
  };
  const mkQ = (name: string, title: string, min: number, runId = "sn-u") => ({
    ...question(runId, min),
    name,
    request: { title, choices: ["Bug", "Intended"] },
  });

  const renderReview = (width: number) => {
    const Harness = mkSnHarness();
    const container = document.createElement("div");
    container.className = "flex h-screen";
    container.style.width = `${width}px`;
    const id = `review-${width}`;
    state.snapshot = {
      workflows: [],
      runs: [run(id, "Review the carousel captions before publishing")],
      questions: [reviewQ(id, "captions.md", true)],
    };
    return render(<Harness id={null} />, { container });
  };

  it.each([976, 1232])("opens a review sheet without crushing the %ipx inbox", async (width) => {
    setup();
    await using _ = await desktop();
    await using screen = await renderReview(width);
    const stage = screen.getByRole("region", { name: "The picked question" }).element();
    const list = screen.getByRole("region", { name: "Questions waiting on you" }).element();
    const heading = screen.getByRole("heading", { name: /Review the carousel/ }).element();
    await screen.getByRole("button", { name: "captions.md" }).click();
    const sheet = screen.getByRole("dialog", { name: "Review file preview" });
    await expect.element(sheet).toBeVisible();
    await expect
      .element(sheet.getByRole("status").filter({ hasText: "captions.md" }))
      .toBeVisible();
    expect(sheet.element().getBoundingClientRect().width).toBe(560);
    expect(stage.hasAttribute("inert") && list.hasAttribute("inert")).toBe(true);
    expect(stage.getBoundingClientRect().width).toBeGreaterThanOrEqual(480);
    expect(heading.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(heading.getBoundingClientRect().height).toBeLessThanOrEqual(
      2 * parseFloat(getComputedStyle(heading).lineHeight),
    );
    await userEvent.keyboard("{Escape}");
    await expect.element(sheet).not.toBeInTheDocument();
    expect(stage.hasAttribute("inert") || list.hasAttribute("inert")).toBe(false);
  });

  it("keeps the inline review resizable across drags and sidebar changes", async () => {
    setup();
    await using _ = await desktop(1600);
    using _width = {
      [Symbol.dispose]: () => localStorage.removeItem("t3code:bots-review-panel-width"),
    };
    await using screen = await renderReview(1296);
    const stage = screen.getByRole("region", { name: "The picked question" });
    const list = screen.getByRole("region", { name: "Questions waiting on you" });
    const handle = screen.getByRole("separator");
    await screen.getByRole("button", { name: "captions.md" }).click();
    await expect.element(handle).toBeVisible();
    const panelWidth = () => handle.element().parentElement!.getBoundingClientRect().width;
    expect(panelWidth()).toBe(440);
    for (const width of [1296, 1488]) {
      screen.container.style.width = `${width}px`;
      await vi.waitFor(() => {
        expect(list.element().getBoundingClientRect().width).toBe(340);
        expect(stage.element().getBoundingClientRect().width).toBe(width - 340 - panelWidth());
      });
      await userEvent.hover(handle);
      await commands.pointerDown();
      {
        await using _release = { [Symbol.asyncDispose]: () => commands.pointerUp() };
        await commands.resetPointer();
        await vi.waitFor(() => expect(panelWidth()).toBe(width - 820));
      }
      await expect.element(handle).toBeVisible();
      expect(stage.element().getBoundingClientRect().width).toBe(480);
    }
    // The saved 668px width must shrink with the inbox, without losing the handle.
    screen.container.style.width = "1296px";
    await vi.waitFor(() => expect(panelWidth()).toBe(476));
    expect(stage.element().getBoundingClientRect().width).toBe(480);
    screen.container.style.width = "1232px";
    await expect.element(screen.getByRole("dialog", { name: "Review file preview" })).toBeVisible();
    screen.container.style.width = "1260px";
    await expect.element(handle).toBeVisible();
    expect(panelWidth()).toBe(440);
  });

  it("keeps retry next to a closed question and usable with its run open", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const view = (tick: number) => (
      <div className="flex h-screen">
        <Harness id={null} tick={tick} />
      </div>
    );
    state.snapshot = {
      workflows: [],
      runs: [run("retry", "Review run")],
      questions: [{ ...question("retry", 1), askingId: "unconfirmed" }],
    };
    state.lost = true;
    await using screen = await render(view(0));
    await screen.getByRole("textbox", { name: /Reason/ }).fill("Retained reason");
    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Answer unconfirmed")).toBeVisible();
    state.snapshot = { ...state.snapshot, questions: [] };
    await screen.rerender(view(1));
    const heading = screen.getByRole("heading", { name: "retry: bug or intended?" }).element();
    const retry = screen.getByRole("button", { name: "Retry confirmation" });
    const status = screen.getByText(/This question was closed somewhere else/);
    await expect.element(retry).toBeVisible();
    const gap =
      retry.element().getBoundingClientRect().top - heading.getBoundingClientRect().bottom;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(48);
    const note = screen.getByText("Retained reason").element();
    const statusGap =
      status.element().getBoundingClientRect().top - note.getBoundingClientRect().bottom;
    expect(statusGap).toBeGreaterThanOrEqual(0);
    expect(statusGap).toBeLessThan(48);
    expect(retry.element().closest("[inert]")).toBeNull();
    await retry.click();
    await vi.waitFor(() => expect(state.commands).toHaveLength(2));
    await screen.getByRole("button", { name: /Open run/ }).click();
    await expect.element(screen.getByText("Run detail Review run")).toBeVisible();
    expect(heading.closest("[inert]")).not.toBeNull();
    expect(retry.element().closest("[inert]")).toBeNull();
    state.lost = false;
    await retry.click();
    await expect.element(retry).not.toBeInTheDocument();
    const [original] = state.commands;
    expect(state.commands).toEqual([original, original, original]);
  });

  it("isolates notes by session on one environment and restores only that session's drafts", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    state.snapshot = { workflows: [], runs: [run("s", "Shared")], questions: [question("s", 1)] };
    await using screen = await render(<Harness id={null} />);
    const box = screen.getByRole("textbox", { name: /Reason/ });
    await box.fill("Private note");
    state.session = null;
    refreshSession();
    await screen.rerender(<Harness id={null} tick={1} />);
    await expect.element(box).toHaveValue("");
    state.session = "session-2";
    refreshSession();
    await screen.rerender(<Harness id={null} tick={2} />);
    await expect.element(box).toHaveValue("");
    await screen.getByRole("button", { name: /Bug/ }).click();
    expect(state.commands).toEqual([{ runId: "s", name: "triage", choice: "Bug" }]);
    // An older peer's empty reply cannot confirm this session's answer.
    await expect.element(box).toBeEnabled();
    state.session = "session-1";
    refreshSession();
    await screen.rerender(<Harness id={null} tick={3} />);
    await expect.element(box).toHaveValue("Private note");
  });

  it("checks a closed answer in its original session and preserves a later edit", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const view = (tick: number) => <Harness id="lost" scope="all" tick={tick} />;
    state.snapshot = {
      workflows: [],
      runs: [run("lost", "Lost reply")],
      questions: [{ ...question("lost", 1), askingId: "old" }],
    };
    state.lost = true;
    await using screen = await render(view(0));
    const box = screen.getByRole("textbox", { name: /Reason/ });
    await box.fill("Original");
    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Answer unconfirmed")).toBeVisible();
    await box.fill("Later edit");
    state.snapshot = { ...state.snapshot, questions: [] };
    await screen.rerender(view(1));
    const retry = screen.getByRole("button", { name: "Retry confirmation" });
    const read = Promise.withResolvers<void>();
    state.read = read.promise;
    await retry.click();
    await expect.element(retry).toBeDisabled();
    state.session = "session-2";
    refreshSession();
    await screen.rerender(view(2));
    expect(screen.getByText("Original").query()).toBeNull();
    read.resolve();
    await read.promise;
    state.session = "session-1";
    refreshSession();
    state.lost = false;
    await screen.rerender(view(3));
    await expect.element(retry).toBeEnabled();
    expect(state.commands).toHaveLength(1);
    await retry.click();
    await expect.element(screen.getByText("Original")).not.toBeInTheDocument();
    expect(state.commands).toHaveLength(2);
    expect(state.commands[1]).toEqual(state.commands[0]);
    await expect.element(screen.getByText("Later edit")).toBeVisible();
  });

  const checked = (id: string) => {
    const revisionHash = state.rehashed;
    const checks = [{ ...CHK, checkedRevisionHash: revisionHash, coverage: "current" }];
    const pinnedInputs = [{ path: id }];
    const review = { ...REV, items: [], checks, pinnedInputs };
    return { ...question(id, 2), request: { revisionHash, data: { review } } };
  };
  const save = (path: string, time: number) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(time);
    const file = [environmentId, REV.projectRoot, path, "edit"] as const;
    FileState.setProjectFileQueryData(...file, "");
    expect(FileState.confirmProjectFileQueryData(...file)).toBe(true);
  };

  it("requires a fresh hash after a pre-mount save even with server clock skew", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const q = checked("skew.md");
    state.snapshot = { workflows: [], runs: [run(q.runId, "Skew")], questions: [q] };
    save(q.runId, Date.parse(q.askedAt) - 30_000);
    await using screen = await render(<Harness id={null} />);
    await expect.element(screen.getByText("Coverage unknown")).toBeVisible();
    await expect.element(screen.getByText("Current")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Refresh hash" }).click();
    state.snapshot = { ...state.snapshot, questions: [{ ...q }] };
    await screen.rerender(<Harness id={null} tick={1} />);
    await expect.element(screen.getByText("Current")).toBeVisible();
  });

  it("scopes project and room rows while observing reviews outside the workspace", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const root = REV.projectRoot;
    const q = checked("hidden.md");
    const runs = [
      { ...run("a", "Alpha"), tags: ["project:C:\\WORKSPACE\\Demo\\"] },
      { ...run("b", "Beta"), tags: [`room:${root}`] },
      { ...run(q.runId, "Foreign"), tags: [`project:${root}2`] },
    ];
    state.snapshot = { workflows: [], runs, questions: [question("a", 0), question("b", 1), q] };
    await using screen = await render(<Harness id={null} workspaceRoot={root} />);
    await expect.element(screen.getByText("2 waiting")).toBeVisible();
    await expect.element(screen.getByRole("option", { name: /Alpha/ })).toBeVisible();
    await expect.element(screen.getByRole("option", { name: /Beta/ })).toBeVisible();
    // Outside the skew window, only an existing observation can detect this save.
    save(q.runId, Date.parse(at(0)));
    await screen.rerender(<Harness id={q.runId} workspaceRoot={root} scope="all" />);
    await expect.element(screen.getByText("This run belongs to another workspace.")).toBeVisible();
    await expect.element(screen.getByText(/Foreign/)).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Back to the runs" }).click();
    await expect.element(screen.getByRole("option", { name: /Alpha/ })).toBeVisible();
    await expect.element(screen.getByRole("option", { name: /Foreign/ })).not.toBeInTheDocument();
    await screen.rerender(<Harness id={null} workspaceRoot={root + "2"} />);
    await expect.element(screen.getByText("Coverage unknown")).toBeVisible();
  });

  it("keeps unresolved snoozes in the workspace tray until retry confirms foreign tags", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const snoozedWorkflowQuestions = { [`laptop:old:triage:${at(1)}`]: at(2) };
    await updateClientSettings({ snoozedWorkflowQuestions, restoredWorkflowRuns: {} });
    state.snapshot = { workflows: [], runs: [], questions: [] };
    state.pendingRunId = "old";
    await using screen = await render(<Harness id={null} workspaceRoot={REV.projectRoot} />);
    await screen.getByRole("button", { name: /Snoozed \(1\)/ }).click();
    await expect.element(screen.getByText(/Loading old/)).toBeVisible();
    await expect.element(screen.getByText("0 waiting")).toBeVisible();
    state.pendingRunId = null;
    state.lookupError = "offline";
    syncRuns();
    const retry = screen.getByRole("button", { name: "Retry old" });
    await expect.element(retry).toBeVisible();
    const foreign = { ...run("old", "Remote"), tags: ["room:/other"] };
    state.unlisted.old = { run: foreign, questions: [question("old", 1)] };
    await retry.click();
    await expect.element(screen.getByText(/Snoozed/)).not.toBeInTheDocument();
    await updateClientSettings({ snoozedWorkflowQuestions: {} });
  });

  it("waits for an unlisted run refetch even when it reuses the question", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const revisionHash = state.rehashed;
    const checks = [{ ...CHK, checkedRevisionHash: revisionHash, coverage: "current" }];
    const request = { revisionHash, data: { review: { ...REV, items: [], checks } } };
    state.snapshot = { workflows: [], runs: [], questions: [] };
    const questions = [{ ...question("old", 1), request }];
    state.unlisted.old = { run: run("old", "Old"), questions };
    await using screen = await render(<Harness id="old" />);
    const current = screen.getByText("Current");
    await expect.element(current).toBeVisible();
    await screen.getByRole("button", { name: "Refresh hash" }).click();
    await expect.element(screen.getByText("Coverage unknown")).toBeVisible();
    state.fetched++;
    await screen.rerender(<Harness id="old" tick={1} />);
    await expect.element(current).toBeVisible();
  });

  it("withdraws Current until a fresh hash and server evidence agree on the saved files", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const checkedRevisionHash = "71f3b508e82d";
    const path = "staged/launch.md";
    const snapshot = (revisionHash = checkedRevisionHash) => {
      const coverage = revisionHash === checkedRevisionHash ? "current" : "earlier_version";
      const critic = { status: "warn", provenance: "blind_critic" };
      const prior = { checkedRevisionHash: "f78101029a32", coverage: "earlier_version" };
      const copy = { ...critic, ...prior, label: "Copy review" };
      const cli = { label: "Content validation", status: "pass", provenance: "cli" };
      const checks = [
        { ...cli, checkedRevisionHash, coverage },
        { ...copy, enforcementTier: "host_enforced", freshThread: true },
        { ...critic, label: "Layout", enforcementTier: "detect_and_stop", freshThread: false },
        { ...critic, label: "Tone", enforcementTier: "advisory" },
        { ...critic, label: "Accessibility", enforcementTier: "unsupported" },
        { label: "Author notes", status: "pass", provenance: "self_claim" },
      ];
      const items = [{ id: "post", path, label: "Launch copy", status: "changed" }];
      const summary = "Review the launch copy before publishing.";
      const data = { review: { ...REV, items, checks, summary } };
      const request = { title: "Review post", revisionHash, choices: ["Approve"], data };
      const runs = [run("post", "Post"), run("other-post", "Same file")];
      const questions = runs.map(({ runId }, i) => ({ ...question(runId, i), request }));
      return { workflows: [], runs, questions };
    };
    state.snapshot = snapshot();
    await using screen = await render(<Harness id={null} />);
    const btn = (name: string | RegExp) => screen.getByRole("button", { name });
    const row = (hasText: string) => screen.getByRole("listitem").filter({ hasText });
    const cli = row("Content validation");
    const label = (item: typeof cli, text: string) => item.getByText(text, { exact: true });
    const unknown = () => expect.element(label(cli, "Coverage unknown")).toBeVisible();
    await expect.element(label(cli, "Current")).toBeVisible();
    await expect.element(label(cli, "CLI")).toBeVisible();
    await expect.element(label(cli, "Enforcement unknown")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Displayed 71f3b508")).toBeVisible();
    await expect.element(label(cli, "Checked 71f3b508")).toBeVisible();
    await expect.element(label(row("Copy review"), "Host-enforced read-only")).toBeVisible();
    await expect.element(label(row("Copy review"), "Fresh thread")).toBeVisible();
    expect(screen.getByText("Fresh thread").all()).toHaveLength(1);
    await expect.element(label(row("Layout"), "Detect-and-stop (after the fact)")).toBeVisible();
    await expect.element(label(row("Tone"), "Advisory")).toBeVisible();
    await expect.element(label(row("Accessibility"), "Unsupported / refused")).toBeVisible();
    await expect.element(label(row("Author notes"), "Self-reported")).toBeVisible();
    await expect.element(label(row("Author notes"), "Enforcement unknown")).toBeVisible();

    const refresh = btn("Refresh hash");
    const reply = Promise.withResolvers<void>();
    state.reply = reply.promise;
    state.rehashed = checkedRevisionHash;
    await refresh.click();
    await unknown();
    reply.resolve();
    await expect.element(refresh).toBeEnabled();
    await unknown();
    const publish = async (tick: number, hash?: string) => {
      state.snapshot = snapshot(hash);
      await screen.rerender(<Harness id={null} tick={tick} />);
    };
    await publish(1);
    await expect.element(label(cli, "Current")).toBeVisible();
    state.fail = "REVISION_MISMATCH: staged files changed";
    await btn(/Approve/).click();
    await expect.element(btn("Retarget")).toBeVisible();
    await publish(2);
    await unknown();
    state.fail = null;
    await refresh.click();
    await unknown();
    await publish(3);
    await expect.element(label(cli, "Current")).toBeVisible();

    await btn(path).click();
    await screen.getByRole("textbox", { name: "Edit file" }).fill("FAIL");
    await unknown();
    await expect.element(label(row("Copy review"), "Earlier version")).toBeVisible();
    await btn("Save").click();
    await expect.element(refresh).toBeEnabled();
    await unknown();
    await screen.getByRole("option", { name: /^Same file / }).click();
    await unknown();
    await screen.getByRole("option", { name: /^Post / }).click();
    state.rehashed = "169da825ddff";
    await refresh.click();
    await publish(4);
    await unknown();
    await publish(5, state.rehashed);
    await expect.element(label(cli, "Earlier version")).toBeVisible();
    await expect.element(label(cli, "Checked 71f3b508")).toBeVisible();
    await expect.element(btn(/Approve/)).toBeEnabled();
    // A save after the server hashed the files but before its snapshot arrives invalidates that hash.
    state.rehashed = checkedRevisionHash;
    await refresh.click();
    await screen.getByRole("textbox", { name: "Edit file" }).fill("edited again");
    await btn("Save").click();
    await publish(6);
    await unknown();
    await refresh.click();
    await publish(7);
    await expect.element(label(cli, "Current")).toBeVisible();
    expect(
      FileState.confirmProjectFileQueryData(environmentId, REV.projectRoot, path, "edited"),
    ).toBe(true);
    await unknown();
  });

  it("disarms a replacement asking and never submits an earlier revision's note", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const snapshot = (askingId: string, revisionHash: string) => ({
      workflows: [],
      runs: [run("edit", "Edited")],
      questions: [{ ...reviewQ("edit", "edited.md", true, revisionHash), askingId }],
    });
    state.snapshot = snapshot("first", "rev-1");
    await using screen = await render(<Harness id={null} />);
    const box = screen.getByRole("textbox", { name: /Reason/ });
    await box.fill("First note");
    await userEvent.keyboard("{Escape}1");
    await expect.element(screen.getByText("Answer Approve? Press", { exact: false })).toBeVisible();
    state.snapshot = snapshot("again", "rev-1");
    await screen.rerender(<Harness id={null} tick={1} />);
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toEqual([]);
    await expect.element(box).toHaveValue("");
    await box.fill("For rev-1 only");
    await screen.getByRole("button", { name: "Refresh hash" }).click();
    state.snapshot = snapshot("again", "rev-2");
    await screen.rerender(<Harness id={null} tick={2} />);
    await expect.element(box).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Retarget" })).toBeVisible();
    await screen.getByRole("button", { name: /2\s+Revise/ }).click();
    const submission = { askingId: "again", submissionId: expect.any(String) };
    expect(state.commands).toEqual([
      { runId: "edit", name: "review" },
      { runId: "edit", name: "review", choice: "Revise", revisionHash: "rev-2", submission },
    ]);
  });

  it.each(["before", "after"])(
    "keeps one closed row when an old reply arrives %s a question reopens and closes elsewhere",
    async (arrival) => {
      setup();
      await using _ = await desktop();
      const Harness = mkSnHarness();
      const first = { ...question("late", 1), askingId: "first" };
      const again = {
        ...first,
        askingId: "again",
        request: { title: "Reopened", choices: ["Yes"] },
      };
      state.snapshot = { workflows: [], runs: [run("late", "Late")], questions: [first] };
      const reply = Promise.withResolvers<void>();
      state.reply = reply.promise;
      await using screen = await render(<Harness id={null} />);
      await screen.getByRole("button", { name: /Bug/ }).click();
      await expect.element(screen.getByText("Sending Bug", { exact: false })).toBeVisible();
      if (arrival === "before") {
        reply.resolve();
        await expect.element(screen.getByText("Queue clear.")).toBeVisible();
        await screen.getByRole("option", { name: /Late.*Bug/ }).click();
      }
      state.snapshot = { ...state.snapshot, questions: [again] };
      await screen.rerender(<Harness id={null} tick={1} />);
      await expect.element(screen.getByRole("button", { name: /Yes/ })).toBeEnabled();
      state.snapshot = { ...state.snapshot, questions: [] };
      await screen.rerender(<Harness id={null} tick={2} />);
      if (arrival === "after") {
        reply.resolve();
        await screen.rerender(<Harness id={null} tick={3} />);
      }
      await expect.element(screen.getByText("Reopened", { exact: true })).toBeVisible();
      await expect
        .element(screen.getByRole("option", { name: /Late.*Closed elsewhere/ }))
        .toBeVisible();
      expect(screen.getByRole("option").all()).toHaveLength(1);
    },
  );

  it("answers one question per double-click, and another while a reply is in flight", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const ids = ["a", "b", "c"];
    state.snapshot = {
      workflows: [],
      runs: ids.map((id) => run(id, `Run ${id}`)),
      questions: ids.map((id, i) => ({ ...question(id, i), askingId: `gesture-${id}` })),
    };
    const reply = Promise.withResolvers<void>();
    state.reply = reply.promise;
    await using screen = await render(<Harness id={null} />);
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const bug = screen.getByRole("button", { name: /Bug/ });
    const asks = (id: string) =>
      expect
        .element(screen.getByRole("heading", { name: `${id}: bug or intended?` }))
        .toBeVisible();
    const answered = () => state.commands.map((input) => (input as { runId: string }).runId);
    await bug.click();
    await expect.element(screen.getByText("Sending Bug", { exact: false })).toBeVisible();
    await screen.getByRole("option", { name: /Run b/ }).click();
    await asks("b");
    state.reply = null;
    await bug.click();
    expect(answered()).toEqual(["a", "b"]);
    await asks("c");
    clock.mockReturnValue(450);
    await bug.click();
    await userEvent.keyboard("1{Enter}");
    expect(answered()).toEqual(["a", "b"]);
    clock.mockReturnValue(500);
    await userEvent.keyboard("{Enter}");
    expect(answered()).toEqual(["a", "b", "c"]);
    reply.resolve();
  });

  // As the bot mission asks: what can't be picked is in the details alone.
  const botReview = (): WorkflowQuestion => ({
    ...question("bot", 1),
    name: "review",
    request: {
      title: "Review the draft",
      choices: ["recheck", "reject"],
      choiceDetails: [
        { value: "approve", label: "Approve & Apply", disabledReason: "The check didn't pass." },
        { value: "recheck", label: "Recheck", approves: false },
        { value: "reject", label: "Reject", approves: false },
      ],
    },
  });

  it("never arms or sends a closed choice, by click or by key", async () => {
    setup();
    await using _ = await desktop();
    const Harness = mkSnHarness();
    state.snapshot = { workflows: [], runs: [run("bot", "Mission")], questions: [botReview()] };
    await using screen = await render(<Harness id={null} />);
    const approve = screen.getByRole("button", { name: /1\s+Approve & Apply/ });
    await expect.element(approve).toBeDisabled();
    await expect.element(approve).toHaveAccessibleDescription("The check didn't pass.");
    await userEvent.keyboard("1{Enter}");
    await expect.element(approve).toHaveAttribute("aria-pressed", "false");
    expect(state.commands).toEqual([]);
    await userEvent.keyboard("2");
    await expect.element(screen.getByText("Answer Recheck? Press", { exact: false })).toBeVisible();
    // A closed choice also leaves the armed one alone.
    await userEvent.keyboard("1{Enter}");
    expect(state.commands).toEqual([expect.objectContaining({ choice: "recheck" })]);
  });

  it("closes the same choices where a run shows its own question", async () => {
    setup();
    await using _ = await desktop();
    const { WorkflowRunFeed } =
      await vi.importActual<typeof import("./WorkflowRunFeed")>("./WorkflowRunFeed");
    const mission = run("bot", "Mission");
    const asked = botReview();
    state.unlisted = { bot: { run: mission, questions: [asked] } };
    state.snapshot = { workflows: [], runs: [], questions: [] };
    await using screen = await render(
      <WorkflowRunFeed
        environmentId={environmentId}
        node={{ run: mission, questions: [asked], children: [] }}
        parent={null}
        shownTab={null}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
        onOpenReference={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Approve & Apply" })).toBeDisabled();
    await expect.element(screen.getByText("The check didn't pass.")).toBeVisible();
    await screen.getByRole("button", { name: "Recheck" }).click();
    expect(state.commands).toEqual([expect.objectContaining({ choice: "recheck" })]);
  });

  it("snoozes, rehydrates from storage, and unsnoozes listed and unlisted questions", async () => {
    setup();
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const uExtra = { run: run("sn-u2", "Snooze Extra"), questions: [question("sn-u2", 0)] };
    state.unlisted = { "sn-u2": uExtra };
    state.snapshot = {
      workflows: [],
      runs: [run("sn-1", "Snooze Alpha"), run("sn-2", "Snooze Beta")],
      questions: [question("sn-1", 1), question("sn-2", 2)],
    };
    const addr = { projectId: "p1", tracker: "github", scope: "acme/app", key: "1" } as const;
    state.references["sn-1"] = [{ kind: "issue", key: "1", label: "#1", address: addr }];
    const vis = (l: ReturnType<typeof browserPage.getByText>) => expect.element(l).toBeVisible();
    {
      await using s0 = await render(<Harness id="sn-u2" />);
      await vis(s0.getByRole("heading", { name: "Snooze Extra" }));
      await userEvent.keyboard("s");
      await vis(s0.getByRole("heading", { name: "Snooze Alpha" }));
      await userEvent.keyboard("s");
      await vis(s0.getByRole("button", { name: /Snoozed \(2\)/ }));
    }
    __resetClientSettingsPersistenceForTests();
    const issTab: WorkflowPaneTab = { kind: "issue", key: "1" };
    {
      await using s1 = await render(<Harness id="sn-1" initTab={issTab} />);
      await vis(s1.getByText("Issue view acme/app#1"));
      await s1.getByRole("button", { name: /Snoozed \(2\)/ }).click();
      await s1.getByRole("button", { name: "Unsnooze Snooze Extra" }).click();
      await vis(s1.getByRole("heading", { name: "Snooze Extra" }));
      expect(s1.getByText("Issue view acme/app#1").query()).toBeNull();
      await vis(s1.getByRole("button", { name: /Snoozed \(1\)/ }));
    }
    __resetClientSettingsPersistenceForTests();
    {
      await using s2 = await render(<Harness id={null} />);
      await vis(s2.getByRole("option", { name: /Snooze Extra/ }));
      await vis(s2.getByRole("button", { name: /Snoozed \(1\)/ }));
    }
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
  });

  it("retries offline unlisted tray lookups and disarms approval when snooze persistence fails", async () => {
    setup();
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const uRun = { run: run("sn-u", "Snooze Unlisted"), questions: [question("sn-u", 0)] };
    state.unlisted = { "sn-u": uRun };
    state.snapshot = {
      workflows: [],
      runs: [run("sn-1", "Snooze Alpha"), run("sn-2", "Snooze Beta")],
      questions: [question("sn-1", 1), question("sn-2", 2)],
    };
    const vis = (l: ReturnType<typeof browserPage.getByText>) => expect.element(l).toBeVisible();
    {
      await using s0 = await render(<Harness id="sn-u" />);
      await vis(s0.getByRole("heading", { name: "Snooze Unlisted" }));
      await userEvent.keyboard("s");
    }
    state.unlisted = {};
    state.lookupError = "offline";
    syncRuns();
    __resetClientSettingsPersistenceForTests();
    await using s = await render(<Harness id={null} />);
    await s.getByRole("button", { name: /Snoozed \(1\)/ }).click();
    await vis(s.getByRole("button", { name: "Retry sn-u" }));
    expect(s.getByRole("button", { name: /Unsnooze/ }).query()).toBeNull();
    [state.lookupError, state.unlisted] = [null, { "sn-u": uRun }];
    syncRuns();
    await s.rerender(<Harness id={null} tick={1} />);
    await vis(s.getByRole("button", { name: "Unsnooze Snooze Unlisted" }));
    const failOnce = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await s.getByRole("option", { name: /Snooze Alpha/ }).click();
    await userEvent.keyboard("1");
    await userEvent.keyboard("s");
    failOnce.mockRestore();
    await vis(s.getByRole("alert"));
    const cmdsBefore = state.commands.length;
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toHaveLength(cmdsBefore);
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
  });

  it("preserves unlisted siblings across pending navigation and live-list reentry", async () => {
    setup();
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
    await using _ = await desktop();
    const Harness = mkSnHarness();
    const uPend = {
      run: run("sn-p", "Pending Nav Unlisted"),
      questions: [
        mkQ("p-1", "Pending First", 0, "sn-p"),
        mkQ("p-2", "Pending Second", 1, "sn-p"),
        mkQ("p-3", "Pending Third", 2, "sn-p"),
      ],
    };
    const baseSnap = {
      workflows: [],
      runs: [run("sn-1", "Snooze Alpha")],
      questions: [question("sn-1", 1)],
    };
    state.snapshot = baseSnap;
    state.unlisted = { "sn-p": uPend };
    const vis = (l: ReturnType<typeof browserPage.getByText>) => expect.element(l).toBeVisible();
    {
      await using s0 = await render(<Harness id="sn-p" />);
      await vis(s0.getByRole("heading", { name: "Pending First" }));
      const navD = Promise.withResolvers<void>();
      state.persist = navD.promise;
      await userEvent.keyboard("s");
      state.pendingRunId = "sn-loading";
      await s0.rerender(<Harness id="sn-loading" tick={1} />);
      navD.resolve();
      state.persist = null;
      state.pendingRunId = null;
    }
    __resetClientSettingsPersistenceForTests();
    state.snapshot = {
      ...baseSnap,
      runs: [...baseSnap.runs, uPend.run],
      questions: [...baseSnap.questions, uPend.questions[1]!, uPend.questions[2]!],
    };
    state.unlisted = {
      "sn-p": { run: uPend.run, questions: [uPend.questions[1]!, uPend.questions[2]!] },
    };
    syncRuns();
    {
      await using s1 = await render(<Harness id="sn-p" />);
      await vis(s1.getByRole("heading", { name: "Pending Second" }));
      await s1.getByRole("button", { name: /Bug/ }).click();
    }
    state.snapshot = baseSnap;
    state.unlisted = { "sn-p": { run: uPend.run, questions: [uPend.questions[2]!] } };
    syncRuns();
    __resetClientSettingsPersistenceForTests();
    {
      await using s2 = await render(<Harness id={null} />);
      await vis(s2.getByRole("option", { name: /Pending Nav Unlisted/ }));
      await s2.getByRole("option", { name: /Pending Nav Unlisted/ }).click();
      await vis(s2.getByRole("heading", { name: "Pending Third" }));
    }
    [state.persist, state.pendingRunId, state.unlisted] = [null, null, {}];
    syncRuns();
    await updateClientSettings({ snoozedWorkflowQuestions: {}, restoredWorkflowRuns: {} });
  });

  it("moves with J on a non-Latin layout unless a shortcut is configured on the key", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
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
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    const press = (key: string, code: string) => {
      const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    };

    // The J and K keys on a Russian layout.
    expect(press("о", "KeyJ")).toBe(true);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(press("л", "KeyK")).toBe(true);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    // Caps Lock types another character, which is not the list's key.
    expect(press("О", "KeyJ")).toBe(false);

    const keybindings = compileResolvedKeybindingsConfig([{ key: "j", command: "thread.jump.1" }]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _keybindings = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
    expect(press("о", "KeyJ")).toBe(false);
    expect(selectedRow()).toContain("#1 Crash");
  });
});
