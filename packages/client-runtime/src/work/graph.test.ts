import { NodeId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunDetail, WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  pageOf,
  pageShowing,
  currentWorkRun,
  summarizeWork,
  summarizeWorkBranch,
  workBranch,
  workChildren,
  workEvidence,
  workPath,
  workReturnKey,
  workShortcuts,
  workStatuses,
} from "./graph.ts";
import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";
import { earlierWorkPages, threadWorkRecords } from "./records.ts";
import { agentForks, deriveWorkGraph, threadWorkKey } from "./sources.ts";
import { workflowWorkNodes } from "./workflowSource.ts";
import {
  at,
  attempt,
  childDetail,
  childShell,
  editItem,
  environmentId,
  largeRunShells,
  leadId,
  leadKey,
  nativeTask,
  projection,
  pullRequest,
  question,
  requestItem,
  run,
  sources,
} from "./workTestFixtures.ts";

const key = threadWorkKey;

describe("deriveWorkGraph", () => {
  it("counts a 121-agent request once each and keeps every problem reachable", () => {
    const shells = largeRunShells().map((shell) =>
      shell.id === "web-sync-10"
        ? {
            ...shell,
            status: "running" as const,
            activityRunStatus: "running" as const,
            pendingRuntimeRequest: question("which-phone"),
            pullRequests: [pullRequest(7, "failing")],
          }
        : shell.id === "web-sync-0"
          ? { ...shell, pullRequests: [pullRequest(8, "passing")] }
          : shell,
    );
    const graph = deriveWorkGraph(sources({ shells }));

    expect(summarizeWorkBranch(graph, leadKey).agentCount).toBe(121);
    expect(workChildren(graph, leadKey)).toEqual([key("web"), key("android"), key("desktop")]);
    const direct = workChildren(graph, key("web-sync"));
    expect(direct).toHaveLength(12);
    // One agent with a failed check and an open question is one agent with both.
    expect(workStatuses(graph.nodes.get(key("web-sync-10"))!)).toEqual(
      new Set(["question", "failure", "pending"]),
    );
    const branch = summarizeWorkBranch(graph, key("web-sync"));
    expect(branch).toMatchObject({
      agentCount: 13,
      counts: { question: 1, failure: 1, pending: 1, passed: 1, unchecked: 11 },
      tone: "failure",
    });
    // The problem sits on the third page of four; its shortcut still leads there.
    expect(pageOf(direct, 0, 3)).toMatchObject({ pageCount: 4, first: 0, total: 12 });
    expect(workShortcuts(graph)).toEqual([
      { nodeKey: key("web-sync-10"), status: "question" },
      { nodeKey: key("web-sync-10"), status: "failure" },
    ]);
    const page = pageShowing(direct, key("web-sync-10"), 3);
    expect(pageOf(direct, page, 3).keys).toContain(key("web-sync-10"));
    expect(workPath(graph, key("web-sync-10")).map((node) => node.key)).toEqual([
      leadKey,
      key("web"),
      key("web-sync"),
      key("web-sync-10"),
    ]);
  });

  it("never turns a branch green for its members' checks", () => {
    const graph = deriveWorkGraph(
      sources({
        shells: ["a", "b"].map((id) =>
          childShell(id, leadId, { pullRequests: [pullRequest(1, "passing")] }),
        ),
        details: new Map([
          [
            leadId,
            projection({
              runs: [run("lead-run", { status: "completed", completedAt: at(12) })],
              items: [requestItem("lead-run")],
            }),
          ],
        ]),
      }),
    );
    expect(summarizeWorkBranch(graph, leadKey)).toMatchObject({
      counts: { passed: 2, unchecked: 1 },
      tone: "neutral",
    });
    expect(summarizeWorkBranch(graph, key("a")).tone).toBe("passed");
  });

  it("separates a report from its checks, and a check that predates the run from a current one", () => {
    const evidence = (checks: ReturnType<typeof pullRequest> | null) => {
      const shell = childShell("a", leadId, checks === null ? {} : { pullRequests: [checks] });
      const node = deriveWorkGraph(sources({ shells: [shell] })).nodes.get(key("a"))!;
      expect(node.reportedDone).toBe(true);
      return workEvidence(node);
    };
    expect(evidence(null)).toEqual({ kind: "unchecked" });
    expect(evidence(pullRequest(3, "failing"))).toMatchObject({
      kind: "failed",
      check: { scope: "jbk/drafts #3" },
    });
    expect(evidence(pullRequest(3, "passing"))).toMatchObject({
      kind: "passed",
      check: { scope: "jbk/drafts #3" },
    });
    expect(evidence(pullRequest(3, "passing", 0.5))).toEqual({ kind: "unchecked" });
    // Someone else's pull request, linked for review, is not evidence about the reviewer.
    expect(evidence({ ...pullRequest(3, "failing"), reviewTarget: true })).toEqual({
      kind: "unchecked",
    });
  });

  it("draws overlapping agents with no dependency between them", () => {
    const graph = deriveWorkGraph(
      sources({
        shells: ["a", "b", "c"].map((id) =>
          childShell(id, leadId, { status: "running", latestRunCompletedAt: null }),
        ),
      }),
    );
    expect(graph.links).toEqual([]);
  });

  it("nests native tasks, tells invocation from delegation and a fork, and drops hidden agents", () => {
    const lead = projection({
      items: [requestItem("lead-run")],
      nodes: [],
      subagents: [
        nativeTask("outer"),
        nativeTask("inner", { parentNodeId: NodeId.make("outer") }),
        nativeTask("secret-task", { childThreadId: ThreadId.make("secret") }),
      ],
    });
    const shells = [childShell("child", leadId), childShell("secret", leadId)];
    const fork = childShell("fork", "child", {
      lineage: {
        rootThreadId: leadId,
        parentThreadId: ThreadId.make("child"),
        relationshipToParent: "fork",
      },
    });
    const ownFork = { ...fork, id: ThreadId.make("own-fork"), createdBy: "user" as const };
    const graph = deriveWorkGraph(
      sources({
        details: new Map([[leadId, lead]]),
        shells: [...shells, ...agentForks(leadId, shells, [...shells, fork, ownFork])],
        isThreadHidden: (id) => id === "secret",
      }),
    );
    expect(
      Object.fromEntries(
        [...graph.nodes].map(([id, node]) => [id, [node.parentKey, node.relation]]),
      ),
    ).toEqual({
      [leadKey]: [null, "lead"],
      "task:outer": [leadKey, "invoked"],
      "task:inner": ["task:outer", "invoked"],
      [key("child")]: [leadKey, "delegated"],
      [key("fork")]: [key("child"), "forked"],
    });
  });

  it("keeps an attempt that was recorded and names the gap of one that was not", () => {
    const child = ThreadId.make("child");
    const detail = (attempts: ReturnType<typeof attempt>[]) =>
      childDetail("child", {
        runs: [run("child-run", { threadId: child, activeAttemptId: attempts.at(-1)!.id })],
        attempts,
      });
    const nodeOf = (attempts: ReturnType<typeof attempt>[]) =>
      deriveWorkGraph(
        sources({
          shells: [childShell("child", leadId), childShell("sibling", leadId)],
          details: new Map([...sources().details, [child, detail(attempts)]]),
        }),
      );
    const failed = attempt("child-run", 1, { status: "failed", completedAt: at(3) });
    const retry = attempt("child-run", 2, { startedAt: at(4) });

    const kept = nodeOf([failed, retry]);
    expect(kept.nodes.get(key("child"))!.gaps).toEqual([]);
    expect(kept.nodes.get(key("child"))!.runs[0]!.attempts).toMatchObject([
      { id: RunAttemptId.make("child-run-attempt-1"), status: "failed" },
      { id: RunAttemptId.make("child-run-attempt-2"), status: "running" },
    ]);
    // Opening an agent does not move it among its siblings.
    expect(workChildren(kept, leadKey)).toEqual([key("child"), key("sibling")]);

    expect(nodeOf([retry]).nodes.get(key("child"))!.gaps).toEqual([
      { kind: "earlier_attempts", count: 2 },
    ]);
  });

  it("follows one request, keeping live work of an earlier one, and says when it may be partial", () => {
    const message = (id: string, createdBy: "user" | "agent") => ({
      id: run(id).userMessageId,
      threadId: leadId,
      runId: RunId.make(id),
      nodeId: null,
      role: "user" as const,
      text: id,
      attachments: [],
      streaming: false,
      createdBy,
      creationSource: "web" as const,
      createdAt: at(0),
      updatedAt: at(0),
    });
    const lead = projection({
      runs: [
        run("old", { ordinal: 1, status: "completed", completedAt: at(2) }),
        run("current", { ordinal: 2, status: "completed", requestedAt: at(3), completedAt: at(5) }),
        run("wake", { ordinal: 3, requestedAt: at(6) }),
        run("later", { ordinal: 4, status: "queued", startedAt: null }),
      ],
      messages: [
        message("old", "user"),
        message("current", "user"),
        message("wake", "agent"),
        message("later", "user"),
      ],
      subagents: [
        nativeTask("old-done", { runId: RunId.make("old"), status: "completed" }),
        nativeTask("old-live", { runId: RunId.make("old") }),
        nativeTask("current-task", { runId: RunId.make("current"), status: "completed" }),
      ],
      items: [requestItem("current"), editItem("wake", "edit", 7)],
    });
    const graph = deriveWorkGraph(sources({ details: new Map([[leadId, lead]]) }));
    expect(graph.nodes.get(leadKey)!.runs.map((entry) => entry.runId)).toEqual(["current", "wake"]);
    expect(workChildren(graph, leadKey)).toEqual(["task:old-live", "task:current-task"]);
    expect(graph.partial).toBe(false);

    const unloaded = { ...lead, turnItems: lead.turnItems.slice(1) };
    expect(deriveWorkGraph(sources({ details: new Map([[leadId, unloaded]]) })).partial).toBe(true);
    expect(deriveWorkGraph(sources({ familyComplete: false })).partial).toBe(true);
  });

  it("keeps the phase, runs and records on one request when the next one is queued or held", () => {
    const user = (id: string) => ({
      id: run(id).userMessageId,
      threadId: leadId,
      runId: RunId.make(id),
      nodeId: null,
      role: "user" as const,
      text: `${id} text`,
      attachments: [],
      streaming: false,
      createdBy: "user" as const,
      creationSource: "web" as const,
      createdAt: at(0),
      updatedAt: at(0),
    });
    const next = run("next", {
      ordinal: 2,
      status: "queued",
      requestedAt: at(6),
      startedAt: null,
      queuePosition: 1,
    });
    const wake = run("wake", {
      ordinal: 3,
      status: "queued",
      requestedAt: at(7),
      startedAt: null,
      queuePosition: 2,
    });
    const node = (runs: ReturnType<typeof run>[]) => {
      const lead = projection({
        runs,
        messages: [user("first"), user("next"), { ...user("wake"), createdBy: "agent" as const }],
        items: [requestItem("first")],
      });
      const graph = deriveWorkGraph(sources({ details: new Map([[leadId, lead]]) }));
      const found = graph.nodes.get(leadKey)!;
      const runIds = new Set<string>(found.runs.map((entry) => entry.runId));
      const records = threadWorkRecords({ nodeKey: leadKey, projection: lead, runIds });
      return {
        phase: found.phase,
        runs: [...runIds],
        current: currentWorkRun(found)?.runId,
        task: found.currentTask,
        records: records.map((record) => record.title),
        partial: graph.partial,
      };
    };
    const ended = run("first", { status: "completed", completedAt: at(5) });
    const queued = {
      runs: ["next"],
      current: "next",
      task: "next text",
      records: ["next text"],
      // Nothing of a request still in the queue can be missing.
      partial: false,
    };
    expect(node([ended, next])).toEqual({ ...queued, phase: "queued" });
    expect(node([ended, { ...next, queueHeld: true }])).toEqual({ ...queued, phase: "held" });
    // While the first still runs, the queued message is another request; its own wake is not.
    expect(node([run("first"), next, wake])).toMatchObject({
      phase: "running",
      runs: ["first", "wake"],
      current: "first",
    });
  });

  it("drops a hidden member of a provider workflow that has no row of its own", () => {
    const task = nativeTask("coordinator", {
      workflow: {
        name: "sweep",
        phases: [],
        agents: [
          { index: 0, label: "open", state: "running" },
          { index: 1, label: "secret", state: "running", childThreadId: ThreadId.make("secret") },
        ],
      } as never,
    });
    const graph = deriveWorkGraph(
      sources({
        details: new Map([
          [leadId, projection({ items: [requestItem("lead-run")], subagents: [task] })],
        ]),
        isThreadHidden: (id) => id === "secret",
      }),
    );
    expect([...graph.nodes].flatMap(([id, node]) => (id === leadKey ? [] : [node.title]))).toEqual([
      "coordinator",
      "open",
    ]);
  });

  it("counts work with no recorded parent, and leads back from it to the request", () => {
    const orphan = childShell("orphan", "never-loaded", {
      status: "running",
      latestRunCompletedAt: null,
      pendingRuntimeRequest: question("which-phone"),
    });
    const graph = deriveWorkGraph(
      sources({ shells: [childShell("child", leadId), orphan, childShell("under", "orphan")] }),
    );
    expect(graph.unlinkedKeys).toEqual([key("orphan")]);
    expect(summarizeWorkBranch(graph, graph.rootKey).counts.question).toBe(0);
    expect(summarizeWork(graph)).toMatchObject({ agentCount: 4, counts: { question: 1 } });
    const back = (id: string) => workReturnKey(graph, id);
    expect([key("under"), key("orphan"), key("child"), leadKey].map(back)).toEqual([
      key("orphan"),
      leadKey,
      leadKey,
      null,
    ]);
  });
});

describe("earlierWorkPages", () => {
  it("asks for the newest gap by its seam, also when no older history is left", () => {
    const graph = deriveWorkGraph(sources({ shells: [childShell("a", leadId)] }));
    const seam = (id: string, ordinal: number) => ({
      seamItemId: editItem("lead-run", id, 1).id,
      ordinal,
      afterOrdinal: ordinal - 5,
      cursor: `before-${id}`,
    });
    const pages = (history: Partial<typeof EMPTY_THREAD_HISTORY_META>) =>
      earlierWorkPages(
        [...graph.nodes.values()],
        new Map([[leadId, { ...EMPTY_THREAD_HISTORY_META, ...history }]]),
      );
    const gaps = [seam("older", 10), seam("newer", 30)];
    for (const hasMoreHistory of [false, true]) {
      expect(pages({ hasMoreHistory, gaps })).toMatchObject([
        { node: { key: leadKey }, input: { threadId: leadId, gapSeamItemId: "newer" } },
      ]);
    }
    expect(pages({ hasMoreHistory: true })[0]!.input).toEqual({ threadId: leadId });
    expect(pages({})).toEqual([]);
  });
});

describe("workflowWorkNodes", () => {
  const step = (name: string, overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
    name,
    kind: "agent",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: null,
    said: null,
    startedAt: "2026-06-20T00:01:00.000Z",
    endedAt: "2026-06-20T00:02:00.000Z",
    ...overrides,
  });
  const detail = (producerSteps: ReadonlyArray<string>): WorkflowRunDetail => ({
    run: {
      runId: "wf",
      workflow: "drafts",
      version: 1,
      title: "Drafts",
      status: "waiting",
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T00:02:00.000Z",
      endedAt: null,
    },
    steps: [
      step("build", { threadId: leadId }),
      step("test", { threadId: "tester", attempts: 2 }),
      step("review", { kind: "ask", status: "running", endedAt: null }),
      step("cooldown", { kind: "sleep", status: "running", endedAt: null }),
    ],
    references: [],
    questions: [
      {
        runId: "wf",
        name: "review",
        askedAt: "2026-06-20T00:02:00.000Z",
        thread: null,
        request: {
          title: "Review",
          data: {
            review: {
              version: 1,
              projectRoot: "/workspace/project",
              summary: "Drafts",
              producerSteps,
              items: [],
              checks: [
                { label: "Unit tests", status: "pass", stepName: "test", provenance: "cli" },
                {
                  label: "Looks right",
                  status: "pass",
                  stepName: "build",
                  provenance: "self_claim",
                },
              ],
            },
          },
        },
      },
    ],
  });
  const graphOf = (
    producerSteps: ReadonlyArray<string>,
    overrides: Parameters<typeof sources>[0] = {},
    steps: Partial<Record<string, Partial<WorkflowStep>>> = {},
  ) => {
    const recorded = detail(producerSteps);
    return deriveWorkGraph(
      sources({
        workflow: workflowWorkNodes(environmentId, {
          ...recorded,
          steps: recorded.steps.map((entry) => ({ ...entry, ...steps[entry.name] })),
        }),
        ...overrides,
      }),
    );
  };

  it("links only the steps a review names, and only when both ends are recorded", () => {
    expect(graphOf(["build", "test"]).links).toEqual([
      { fromKey: "step:wf:build", toKey: "step:wf:review", meaning: "required_by_review" },
      { fromKey: "step:wf:test", toKey: "step:wf:review", meaning: "required_by_review" },
    ]);
    expect(graphOf(["gone"]).links).toEqual([]);
    expect(graphOf([]).links).toEqual([]);
  });

  it("puts the lead under its step, counts only agents and never trusts a self-claim", () => {
    const graph = graphOf(["test"]);
    expect(graph.rootKey).toBe("workflow:wf");
    expect(workPath(graph, leadKey).map((node) => node.key)).toEqual([
      "workflow:wf",
      "step:wf:build",
      leadKey,
    ]);
    expect(workBranch(graph, "workflow:wf").filter((node) => node.kind === "agent")).toHaveLength(
      2,
    );
    const tester = graph.nodes.get(key("tester"))!;
    expect(workEvidence(tester)).toMatchObject({ kind: "passed", check: { label: "Unit tests" } });
    // A retried step keeps a count and its latest state, not what the first try did.
    expect(tester.gaps).toEqual([{ kind: "earlier_step_attempts", count: 2 }]);
    const lead = graph.nodes.get(leadKey)!;
    expect(lead.checks).toMatchObject([{ label: "Looks right" }]);
    expect(workEvidence(lead)).toEqual({ kind: "none" });
    expect(graph.nodes.get("step:wf:cooldown")).toMatchObject({ kind: "step", phase: "waiting" });

    const hiding = graphOf(["test"], { isThreadHidden: (id) => id === "tester" });
    expect([hiding.nodes.has(key("tester")), hiding.nodes.has("step:wf:test")]).toEqual([
      false,
      true,
    ]);
  });

  it("keeps what the workflow recorded of an agent once its own thread is known or opened", () => {
    const tester = ThreadId.make("tester");
    const steps = { build: { attempts: 3 } };
    const running = { status: "running", latestRunCompletedAt: null } as const;
    const opened = { details: new Map([...sources().details, [tester, childDetail("tester")]]) };
    // Delegated by the lead too, so its row is recorded before the workflow's.
    const delegated = { shells: [childShell("tester", leadId, running)] };
    for (const overrides of [opened, delegated, { ...opened, ...delegated }]) {
      const graph = graphOf(["test"], overrides, steps);
      expect(graph.nodes.get(key("tester"))).toMatchObject({
        phase: "running",
        parentKey: "step:wf:test",
        relation: "workflow_step",
        gaps: [{ kind: "earlier_step_attempts", count: 2 }],
        checks: [{ label: "Unit tests" }],
        workflowStep: { environmentId, workflowRunId: "wf", step: "test", attempt: 2 },
      });
      expect(graph.nodes.get(leadKey)).toMatchObject({
        parentKey: "step:wf:build",
        gaps: [{ kind: "earlier_step_attempts", count: 3 }],
        checks: [{ label: "Looks right" }],
        workflowStep: { step: "build", attempt: 3 },
      });
    }
    // The step can fail on what its agent delivered, which the agent's own thread never says.
    const failing = { test: { status: "failed" as const, detail: "The reply was not valid" } };
    const done = childDetail("tester", {
      runs: [run("tester-run", { threadId: tester, status: "completed", completedAt: at(2) })],
    });
    const failed = graphOf([], { details: new Map([[tester, done]]) }, failing);
    expect(failed.nodes.get(key("tester"))).toMatchObject({
      reportedDone: true,
      failure: "The reply was not valid",
    });
  });

  it("counts a running step once, as its agent or as the step when nothing under it runs", () => {
    const ended = { status: "completed", endedAt: "2026-06-20T00:03:00.000Z" } as const;
    const idle = { build: ended, review: ended, cooldown: ended };
    const done = projection({
      runs: [run("lead-run", { status: "completed", completedAt: at(1) })],
      items: [requestItem("lead-run")],
    });
    const details = new Map([[leadId, done]]);
    const pending = (graph: ReturnType<typeof graphOf>, of: string) =>
      summarizeWorkBranch(graph, of).counts.pending;

    const testing = { ...idle, test: { status: "running", endedAt: null } as const };
    const busy = graphOf([], { details }, testing);
    expect([pending(busy, "workflow:wf"), pending(busy, "step:wf:test")]).toEqual([1, 1]);
    const sleeping = graphOf([], { details }, { build: ended, review: ended });
    expect(pending(sleeping, "workflow:wf")).toBe(1);
    // Between steps, the workflow itself is what has not finished.
    expect(pending(graphOf([], { details }, idle), "workflow:wf")).toBe(1);
  });

  it("keeps a workflow that no longer names the lead reachable instead of losing it", () => {
    const graph = graphOf([], {}, { build: { threadId: "another-try" } });
    expect(graph.rootKey).toBe(leadKey);
    expect(graph.unlinkedKeys).toEqual(["workflow:wf"]);
    expect(workReturnKey(graph, "workflow:wf")).toBe(leadKey);
  });
});
