import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

import type { ThreadStructure } from "../state/models.ts";
import { formatSubagentDisplayTitle, subagentDetailPreview } from "../state/subagentDisplay.ts";
import { promptTitle } from "../state/subagentRuntime.ts";
import { partitionProjectionSubagents } from "../state/threadSubagents.ts";
import { selectLatestSubagentsByChildThread } from "../state/threadRelationships.ts";
import {
  buildWorkGraph,
  isPendingWorkPhase,
  type WorkCheck,
  type WorkGap,
  type WorkGraph,
  type WorkLink,
  type WorkNode,
  type WorkPhase,
  type WorkQuestion,
  type WorkRun,
} from "./graph.ts";
import { newestFirst, threadWorkRecords } from "./records.ts";
import {
  deriveThreadWork,
  epochMs,
  isoMs,
  pendingRunRequests,
  requestRuns,
  type ThreadRun,
} from "./threadWork.ts";

type Shell = OrchestrationV2ThreadShell;
type Subagent = OrchestrationV2Subagent;

export const threadWorkKey = (threadId: ThreadId | string) => `thread:${threadId}`;

export interface WorkSources {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly leadShell: Shell | null;
  /** Synchronized detail: the lead's, and that of the agents the viewer has open. */
  readonly details: ReadonlyMap<ThreadId, ThreadStructure>;
  /** Details whose stream is not current while the summaries are, so a summary knows the state. */
  readonly staleDetails?: ReadonlySet<ThreadId>;
  /** Every authorized row under the lead the client holds; summaries only. */
  readonly shells: ReadonlyArray<Shell>;
  /** False while the family read is pending, failed or unsupported, so agents may be missing. */
  readonly familyComplete: boolean;
  readonly isThreadHidden?: (threadId: ThreadId) => boolean;
  /** Nodes and links of the workflow run the lead is a step of, once the viewer loads it. */
  readonly workflow?: {
    readonly nodes: ReadonlyArray<WorkNode>;
    readonly links: ReadonlyArray<WorkLink>;
  };
  readonly resolve?: M;
}

/** Threads an agent forked under the lead's tree. A person's own fork is a request of its own. */
export function agentForks(
  threadId: ThreadId,
  descendants: ReadonlyArray<Shell>,
  family: ReadonlyArray<Shell>,
): ReadonlyArray<Shell> {
  const held = new Set<ThreadId>([threadId, ...descendants.map((shell) => shell.id)]);
  return family.filter(
    ({ id, createdBy, lineage }) =>
      !held.has(id) &&
      createdBy === "agent" &&
      lineage.relationshipToParent === "fork" &&
      lineage.parentThreadId !== null &&
      held.has(lineage.parentThreadId),
  );
}

const parentThreadKey = ({ lineage }: Pick<Shell, "lineage">) =>
  lineage.parentThreadId === null ? null : threadWorkKey(lineage.parentThreadId);

const relationOf = (thread: Pick<Shell, "lineage" | "creationSource">): WorkNode["relation"] =>
  thread.lineage.relationshipToParent === "fork"
    ? "forked"
    : thread.creationSource === "provider"
      ? "invoked"
      : "delegated";

const workRun = (
  environmentId: EnvironmentId,
  run: ThreadRun,
  attempts: ThreadStructure["attempts"],
): WorkRun => ({
  environmentId,
  runId: run.id,
  status: run.status,
  requestedAtMs: epochMs(run.requestedAt),
  startedAtMs: epochMs(run.workStartedAt ?? run.startedAt),
  endedAtMs: epochMs(run.completedAt),
  queuePosition: run.queuePosition ?? null,
  attempts: attempts
    .filter((attempt) => attempt.runId === run.id)
    .map((attempt) => ({
      id: attempt.id,
      ordinal: attempt.attemptOrdinal,
      status: attempt.status,
      reason: attempt.reason,
      startedAtMs: epochMs(attempt.startedAt),
      endedAtMs: epochMs(attempt.completedAt),
    }))
    .sort((left, right) => left.ordinal - right.ordinal),
});

/** An attempt number the thread no longer holds a record for is a gap, never an invented attempt. */
const attemptGaps = (runs: ReadonlyArray<WorkRun>): ReadonlyArray<WorkGap> =>
  runs.flatMap(({ attempts }) => {
    const count = attempts?.at(-1)?.ordinal ?? 0;
    return count > (attempts?.length ?? 0) ? [{ kind: "earlier_attempts" as const, count }] : [];
  });

/**
 * Pull request checks run outside the agent, so they are independent evidence for exactly that
 * pull request. A pull request under review is another author's work.
 */
function pullRequestChecks(
  thread: Pick<Shell, "pullRequests">,
  startedAtMs: number | null,
  resolve: M,
): ReadonlyArray<WorkCheck> {
  return (thread.pullRequests ?? []).flatMap((link) => {
    const state = link.snapshot?.checksState;
    if (!state || link.reviewTarget === true || link.source === "stack-dismissed") return [];
    const atMs = isoMs(link.snapshot?.syncedAt);
    return [
      {
        key: link.url,
        label: resolve(msg("Pull request checks")),
        result: state === "passing" ? "passed" : state === "failing" ? "failed" : "pending",
        scope: `${link.repository} #${link.number}`,
        atMs,
        // Read before this run began, so it cannot cover what the run produced.
        superseded: atMs !== null && startedAtMs !== null && atMs < startedAtMs,
        independent: true,
      } satisfies WorkCheck,
    ];
  });
}

const EMPTY_NODE = {
  kind: "agent",
  target: null,
  currentTask: null,
  questions: [],
  failure: null,
  failureClass: null,
  gaps: [],
  checks: [],
  runs: [],
  currentRunId: null,
  workflowStep: null,
} satisfies Partial<WorkNode>;

const failureText = (message: string | null | undefined, resolve: M) =>
  message?.trim() || resolve(msg("Failed, with no reason recorded"));

function recordedFailureClass(projection: ThreadStructure, run: ThreadRun | null) {
  const last = projection.turnItems.findLast(
    (item) => item.type === "error" && item.runId === run?.id,
  );
  return last?.type === "error" ? last.failure.class : null;
}

function detailNode(
  key: string,
  parent: Pick<WorkNode, "parentKey" | "relation">,
  environmentId: EnvironmentId,
  projection: ThreadStructure,
  shell: Shell | null,
  resolve: M,
): WorkNode {
  const { thread } = projection;
  const work = deriveThreadWork(projection);
  const scope = requestRuns(projection);
  const runs = scope.map((run) => workRun(environmentId, run, projection.attempts));
  const startedAtMs = runs.find((run) => run.startedAtMs !== null)?.startedAtMs ?? null;
  const pending = isPendingWorkPhase(work.phase);
  const records = threadWorkRecords({
    nodeKey: key,
    projection,
    runIds: new Set(work.run === null ? [] : [work.run.id]),
    resolve,
  });
  const failure = records.findLast((record) => record.kind === "failure");
  return {
    ...EMPTY_NODE,
    ...parent,
    key,
    environmentId,
    title: formatSubagentDisplayTitle(thread.title),
    providerInstanceId: thread.providerInstanceId,
    driver:
      projection.providerThreads.find((entry) => entry.id === work.attempt?.providerThreadId)
        ?.driver ?? null,
    model: thread.modelSelection.model,
    target: { environmentId, threadId: thread.id },
    phase: work.phase,
    reportedDone: work.phase === "completed",
    currentTask: newestFirst(records)[0]?.title ?? null,
    questions: eitherQuestions(
      pendingRunRequests(projection, work.run).map(questionOf),
      shell === null ? [] : shellQuestions(shell),
    ),
    failure: work.phase === "failed" ? failureText(failure?.title, resolve) : null,
    failureClass: work.phase === "failed" ? recordedFailureClass(projection, work.run) : null,
    gaps: attemptGaps(runs),
    checks: pullRequestChecks(shell ?? thread, epochMs(work.run?.startedAt), resolve),
    runs,
    currentRunId: work.run?.id ?? null,
    startedAtMs,
    endedAtMs: pending ? null : (runs.at(-1)?.endedAtMs ?? null),
    changedAtMs: newestFirst(records)[0]?.atMs ?? epochMs(work.run?.requestedAt),
  };
}

function shellPhase(shell: Shell): WorkPhase {
  if (shell.limitRecovery) return "paused";
  const status = shell.activityRunStatus ?? shell.status;
  switch (status) {
    case "idle":
      return "unknown";
    case "preparing":
    case "starting":
      return "starting";
    case "running":
      return shell.blockedOnThreadWait === true ||
        (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.blocking !== false)
        ? "waiting"
        : "running";
    case "completed":
      return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
        ? "waiting"
        : "completed";
    default:
      return status;
  }
}

const questionOf = (
  request: Pick<NonNullable<Shell["pendingRuntimeRequest"]>, "id" | "kind" | "createdAt">,
): WorkQuestion => ({
  key: request.id,
  kind: request.kind === "user_input" ? "question" : "approval",
  requestId: request.id,
  askedAtMs: epochMs(request.createdAt),
});

/** A loaded window can lack the row a question hangs on, so a question in either record shows. */
const eitherQuestions = (
  detail: ReadonlyArray<WorkQuestion>,
  summary: ReadonlyArray<WorkQuestion>,
): ReadonlyArray<WorkQuestion> => {
  const known = new Set(detail.map((question) => question.key));
  return [...detail, ...summary.filter((question) => !known.has(question.key))];
};

function shellQuestions(shell: Shell): ReadonlyArray<WorkQuestion> {
  const request = shell.pendingRuntimeRequest;
  if (request !== null) {
    return [questionOf(request)];
  }
  return backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? [])
    ? [{ key: `${shell.id}:user-action`, kind: "question", requestId: null, askedAtMs: null }]
    : [];
}

function recordPhase(subagent: Subagent): WorkPhase {
  if (subagent.status === "idle") {
    return subagent.parked === true ? "parked" : subagent.result === null ? "unknown" : "completed";
  }
  return subagent.status === "pending" ? "queued" : subagent.status;
}

const recordTitle = (subagent: Subagent, resolve: M) =>
  formatSubagentDisplayTitle(
    subagent.title?.trim() || promptTitle(subagent.prompt) || resolve(msg("Agent")),
  );

/** An agent known only from the task its parent recorded. */
function recordNode(
  environmentId: EnvironmentId,
  key: string,
  parentKey: string,
  subagent: Subagent,
  resolve: M,
): WorkNode {
  const phase = recordPhase(subagent);
  const remote = subagent.remoteChild;
  const startedAtMs = epochMs(subagent.startedAt);
  const endedAtMs = epochMs(subagent.completedAt);
  return {
    ...EMPTY_NODE,
    key,
    parentKey,
    environmentId: remote?.environmentId ?? environmentId,
    relation: subagent.origin === "provider_native" ? "invoked" : "delegated",
    title: recordTitle(subagent, resolve),
    providerInstanceId: subagent.providerInstanceId,
    driver: subagent.driver,
    model: subagent.modelSelection?.model ?? subagent.model,
    target:
      remote === undefined
        ? null
        : {
            environmentId: remote.environmentId,
            threadId: remote.threadId,
            linkedLabel: remote.label,
          },
    phase,
    reportedDone: phase === "completed",
    currentTask: subagentDetailPreview(subagent),
    failure: phase === "failed" ? failureText(subagent.result, resolve) : null,
    runs:
      remote?.runId === undefined
        ? []
        : [
            {
              environmentId: remote.environmentId,
              runId: remote.runId,
              status: "unknown",
              requestedAtMs: null,
              startedAtMs,
              endedAtMs,
              queuePosition: null,
              attempts: null,
            },
          ],
    currentRunId: remote?.runId ?? null,
    startedAtMs,
    endedAtMs,
    changedAtMs: epochMs(subagent.updatedAt),
  };
}

function shellNode(
  environmentId: EnvironmentId,
  shell: Shell,
  parentKey: string | null,
  record: Subagent | undefined,
  resolve: M,
): WorkNode {
  // The parent's stream is live, so a task it recorded later than this summary knows better.
  const newer =
    record !== undefined &&
    DateTime.toEpochMillis(record.updatedAt) > DateTime.toEpochMillis(shell.updatedAt);
  const phase =
    record !== undefined && (newer || shellPhase(shell) === "unknown")
      ? recordPhase(record)
      : shellPhase(shell);
  const startedAtMs = epochMs(shell.activityRunStartedAt ?? shell.latestRunStartedAt);
  const live = isPendingWorkPhase(phase);
  const endedAtMs = live ? null : epochMs(shell.latestRunCompletedAt);
  const runId = shell.activeRunId ?? shell.latestRunId;
  const reply = shell.latestVisibleMessage;
  return {
    ...EMPTY_NODE,
    key: threadWorkKey(shell.id),
    parentKey,
    environmentId,
    relation: relationOf(shell),
    title: formatSubagentDisplayTitle(shell.title),
    providerInstanceId: shell.providerInstanceId,
    driver: record?.driver ?? null,
    model: shell.modelSelection.model,
    target: { environmentId, threadId: shell.id },
    phase,
    reportedDone: phase === "completed",
    currentTask:
      (record === undefined ? null : subagentDetailPreview(record)) ??
      (reply?.role === "assistant"
        ? subagentDetailPreview({ status: "completed", result: reply.text })
        : null),
    questions: newer && !live ? [] : shellQuestions(shell),
    failure:
      phase === "failed" ? failureText(shell.lastError ?? record?.result ?? null, resolve) : null,
    failureClass: phase === "failed" ? (shell.lastErrorClass ?? null) : null,
    checks: pullRequestChecks(shell, startedAtMs, resolve),
    runs:
      runId === null
        ? []
        : [
            {
              environmentId,
              runId,
              status:
                shell.activityRunStatus ?? (shell.status === "idle" ? "unknown" : shell.status),
              requestedAtMs: epochMs(shell.latestRunRequestedAt),
              startedAtMs,
              endedAtMs,
              queuePosition: null,
              attempts: null,
            },
          ],
    currentRunId: runId,
    startedAtMs,
    endedAtMs,
    changedAtMs: epochMs(shell.updatedAt),
  };
}

/** The members of a provider-native workflow, which only its coordinator records. */
function memberNodes(
  input: WorkSources,
  subagent: Subagent,
  parentKey: string,
  shells: ReadonlyMap<ThreadId, Shell>,
  resolve: M,
): WorkNode[] {
  return (subagent.workflow?.agents ?? []).flatMap((agent) => {
    if (agent.childThreadId !== undefined && input.isThreadHidden?.(agent.childThreadId)) return [];
    const shell = agent.childThreadId === undefined ? undefined : shells.get(agent.childThreadId);
    if (shell !== undefined) {
      return [shellNode(input.environmentId, shell, parentKey, undefined, resolve)];
    }
    const phase: WorkPhase =
      agent.state === "failed" && agent.stopped === true ? "cancelled" : agent.state;
    const member: WorkNode = {
      ...EMPTY_NODE,
      environmentId: input.environmentId,
      key:
        agent.childThreadId === undefined
          ? `member:${subagent.id}:${agent.index}`
          : threadWorkKey(agent.childThreadId),
      parentKey,
      relation: "invoked",
      title: agent.label,
      providerInstanceId: subagent.providerInstanceId,
      driver: subagent.driver,
      model: agent.model ?? null,
      phase,
      reportedDone: phase === "completed",
      currentTask: agent.result
        ? subagentDetailPreview({ status: "completed", result: agent.result })
        : null,
      failure: phase === "failed" ? failureText(agent.result, resolve) : null,
      gaps:
        (agent.attempt ?? 1) > 1
          ? [{ kind: "earlier_attempts", count: agent.attempt! } satisfies WorkGap]
          : [],
      startedAtMs: agent.startedAt ?? null,
      endedAtMs: agent.completedAt ?? null,
      changedAtMs: agent.completedAt ?? agent.startedAt ?? agent.queuedAt ?? null,
    };
    return [member];
  });
}

/**
 * Child threads that belong to the lead's request. A child of an earlier request stays while
 * anything under it is still working, so live work never disappears from view.
 */
function requestShells(
  input: WorkSources,
  lead: ThreadStructure | undefined,
  recordByThread: ReadonlyMap<ThreadId, Subagent>,
): ReadonlyArray<Shell> {
  const byId = new Map(input.shells.map((shell) => [shell.id, shell]));
  const hidden = input.isThreadHidden ?? (() => false);
  const runs = lead === undefined ? [] : requestRuns(lead);
  const runIds = new Set<string>(runs.map((run) => run.id));
  const requestedAtMs = epochMs(runs[0]?.requestedAt);
  const topOf = (shell: Shell): Shell | null => {
    const seen = new Set<ThreadId>();
    let current = shell;
    while (!seen.has(current.id)) {
      if (hidden(current.id)) return null;
      seen.add(current.id);
      const parentId = current.lineage.parentThreadId;
      const parent = parentId === null ? undefined : byId.get(parentId);
      if (parentId === input.threadId || parent === undefined) return current;
      current = parent;
    }
    return null;
  };
  const tops = input.shells.map((shell) => ({ shell, top: topOf(shell) }));
  const working = new Set(
    tops.flatMap(({ shell, top }) =>
      top !== null && isPendingWorkPhase(shellPhase(shell)) ? [top.id] : [],
    ),
  );
  const inRequest = (top: Shell) => {
    if (lead === undefined || working.has(top.id)) return true;
    const record = recordByThread.get(top.id);
    return record?.runId != null
      ? runIds.has(record.runId)
      : requestedAtMs === null || DateTime.toEpochMillis(top.createdAt) >= requestedAtMs;
  };
  // Assignment order, which the tasks of an opened agent are recorded in too.
  return tops
    .flatMap(({ shell, top }) => (top !== null && inRequest(top) ? [shell] : []))
    .sort((a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt));
}

/** Nodes for the tasks one thread's detail records. */
function recordedNodes(
  input: WorkSources,
  owner: ThreadStructure,
  shells: ReadonlyMap<ThreadId, Shell>,
  resolve: M,
): WorkNode[] {
  const ownerKey = threadWorkKey(owner.thread.id);
  const hidden = input.isThreadHidden ?? (() => false);
  const { eligible } = partitionProjectionSubagents(owner);
  const latest = new Set(selectLatestSubagentsByChildThread(eligible).values());
  const runIds = new Set<string>(requestRuns(owner).map((run) => run.id));
  const keyOf = (subagent: Subagent) =>
    subagent.childThreadId !== null
      ? threadWorkKey(subagent.childThreadId)
      : subagent.remoteChild !== undefined
        ? `remote:${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`
        : `task:${subagent.id}`;
  const shown = eligible.filter(
    (subagent) =>
      (subagent.childThreadId === null || latest.has(subagent)) &&
      (subagent.childThreadId === null || !hidden(subagent.childThreadId)) &&
      (subagent.runId === null ||
        runIds.has(subagent.runId) ||
        isPendingWorkPhase(recordPhase(subagent))),
  );
  const keyByNode = new Map<string, string>(shown.map((entry) => [entry.id, keyOf(entry)]));
  const nodesById = new Map(owner.nodes.map((node) => [node.id as string, node]));
  // A nested task's parent is the nearest task above it in the turn's own node tree.
  const parentKeyOf = (subagent: Subagent) => {
    const seen = new Set<string>([subagent.id]);
    let nodeId: string | null = subagent.parentNodeId;
    while (nodeId !== null && !seen.has(nodeId)) {
      const key = keyByNode.get(nodeId);
      if (key !== undefined && key !== keyOf(subagent)) return key;
      seen.add(nodeId);
      nodeId = nodesById.get(nodeId)?.parentNodeId ?? null;
    }
    return ownerKey;
  };
  // Follow-ups sent to one linked thread are that one agent, in its latest state.
  const agents = new Map(shown.map((subagent) => [keyOf(subagent), subagent]));
  return [...agents].flatMap(([key, subagent]) => {
    const shell = subagent.childThreadId === null ? undefined : shells.get(subagent.childThreadId);
    const node =
      shell === undefined
        ? recordNode(input.environmentId, key, parentKeyOf(subagent), subagent, resolve)
        : shellNode(input.environmentId, shell, parentKeyOf(subagent), subagent, resolve);
    return [node, ...memberNodes(input, subagent, key, shells, resolve)];
  });
}

/** Where a thread that moved to a linked environment goes on. */
function handoffNode(thread: Pick<Shell, "id" | "title" | "handoff">): WorkNode[] {
  const { handoff } = thread;
  if (handoff?.state !== "departed") return [];
  return [
    {
      ...EMPTY_NODE,
      key: `remote:${handoff.environmentId}:${handoff.threadId}`,
      parentKey: threadWorkKey(thread.id),
      environmentId: handoff.environmentId,
      relation: "handed_off",
      title: formatSubagentDisplayTitle(thread.title),
      providerInstanceId: null,
      driver: null,
      model: null,
      target: {
        environmentId: handoff.environmentId,
        threadId: handoff.threadId,
        linkedLabel: handoff.label,
      },
      phase: "unknown",
      reportedDone: false,
      startedAtMs: null,
      endedAtMs: null,
      changedAtMs: null,
    },
  ];
}

/**
 * A workflow records facts about its agent that the agent's own thread never does: which step it
 * runs, how often that was tried, what a review checked. They hold whatever else is loaded.
 */
const withWorkflowStep = (node: WorkNode, step: WorkNode): WorkNode => ({
  ...node,
  parentKey: step.parentKey,
  relation: step.relation,
  workflowStep: step.workflowStep,
  // A step read as failed says nothing about an agent that has started again since.
  failure: node.failure ?? (isPendingWorkPhase(node.phase) ? null : step.failure),
  gaps: [...node.gaps, ...step.gaps],
  checks: [...node.checks, ...step.checks],
});

export function deriveWorkGraph(input: WorkSources): WorkGraph {
  const resolve = input.resolve ?? mSource;
  const { environmentId, threadId, details } = input;
  const leadKey = threadWorkKey(threadId);
  const lead = details.get(threadId);
  const workflowNodes = (input.workflow?.nodes ?? []).filter(
    ({ key, target }) =>
      key === leadKey || target === null || !input.isThreadHidden?.(target.threadId),
  );
  const leadPlace = { parentKey: null, relation: "lead" as const };
  const recordByThread = selectLatestSubagentsByChildThread(
    lead === undefined ? [] : partitionProjectionSubagents(lead).eligible,
  );
  const shells = requestShells(input, lead, recordByThread);
  const shellsById = new Map(shells.map((shell) => [shell.id, shell]));
  const summaries: WorkNode[] = [
    ...[...details.values()].flatMap((owner) => recordedNodes(input, owner, shellsById, resolve)),
    ...shells.map((shell) =>
      shellNode(environmentId, shell, parentThreadKey(shell), undefined, resolve),
    ),
    ...workflowNodes,
    ...[...(input.leadShell === null ? [] : [input.leadShell]), ...shells].flatMap(handoffNode),
  ];
  if (lead === undefined && input.leadShell !== null) {
    summaries.unshift({
      ...shellNode(environmentId, input.leadShell, null, undefined, resolve),
      ...leadPlace,
    });
  }
  const nodes = new Map<string, WorkNode>();
  for (const node of summaries) if (!nodes.has(node.key)) nodes.set(node.key, node);
  // Detail replaces the summary in place, so opening an agent never moves it among its siblings.
  for (const [id, detail] of details) {
    const key = threadWorkKey(id);
    const known = nodes.get(key);
    const isLead = id === threadId;
    const shell = isLead ? input.leadShell : (shellsById.get(id) ?? null);
    const loaded = detailNode(
      key,
      isLead
        ? leadPlace
        : {
            parentKey: known?.parentKey ?? parentThreadKey(detail.thread),
            relation: known?.relation ?? relationOf(detail.thread),
          },
      environmentId,
      detail,
      shell,
      resolve,
    );
    nodes.set(
      key,
      shell !== null && input.staleDetails?.has(id)
        ? { ...loaded, ...currentState(shellNode(environmentId, shell, null, undefined, resolve)) }
        : loaded,
    );
  }
  for (const step of workflowNodes) {
    const node = nodes.get(step.key);
    if (node !== undefined && node !== step) nodes.set(step.key, withWorkflowStep(node, step));
  }
  return buildWorkGraph({
    leadKey,
    nodes: [...nodes.values()],
    links: input.workflow?.links ?? [],
    partial: lead === undefined || !input.familyComplete || !requestLoaded(lead),
  });
}

const currentState = (node: WorkNode) => ({
  phase: node.phase,
  reportedDone: node.reportedDone,
  questions: node.questions,
  failure: node.failure,
  failureClass: node.failureClass,
  endedAtMs: node.endedAtMs,
});

/**
 * Whether the message that started the request is loaded, and so every row after it. One still in
 * the queue has no rows yet.
 */
function requestLoaded(projection: ThreadStructure): boolean {
  const [first] = requestRuns(projection);
  return (
    first === undefined ||
    first.status === "queued" ||
    projection.turnItems.some(
      (item) => item.type === "user_message" && item.messageId === first.userMessageId,
    )
  );
}
