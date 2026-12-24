import type {
  EnvironmentId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/** What the recorded state says a piece of work is doing. Evidence and stream health are separate. */
export type WorkPhase =
  | "queued"
  | "held"
  | "starting"
  | "running"
  | "waiting"
  | "paused"
  | "parked"
  | "retrying"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "rolled_back"
  | "unknown";

const PENDING_PHASES: ReadonlySet<WorkPhase> = new Set([
  "queued",
  "held",
  "starting",
  "running",
  "waiting",
  "paused",
  "parked",
  "retrying",
]);

export const isPendingWorkPhase = (phase: WorkPhase): boolean => PENDING_PHASES.has(phase);

/** How a node came to be under its parent, as recorded. */
export type WorkRelation =
  | "lead"
  | "delegated"
  | "invoked"
  | "forked"
  | "handed_off"
  | "workflow_step"
  | "unlinked";

export interface WorkCheck {
  readonly key: string;
  readonly label: string;
  readonly result: "passed" | "failed" | "warned" | "pending";
  /** What the check covered. A pass says nothing about anything outside it. */
  readonly scope: string;
  readonly atMs: number | null;
  /** Covers an earlier version of the work, so it no longer describes the result. */
  readonly superseded: boolean;
  /** False for an agent's own claim, which never counts as verification. */
  readonly independent: boolean;
}

export interface WorkQuestion {
  readonly key: string;
  readonly kind: "question" | "approval" | "workflow_question";
  readonly requestId: RuntimeRequestId | null;
  readonly askedAtMs: number | null;
}

export interface WorkAttempt {
  readonly id: RunAttemptId;
  readonly ordinal: number;
  readonly status:
    | "pending"
    | "running"
    | "completed"
    | "interrupted"
    | "failed"
    | "cancelled"
    | "superseded";
  readonly reason: "initial" | "steering_restart" | "retry" | "provider_recovery";
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
}

/**
 * `count` attempts are recorded, but only the latest one's state was kept. A workflow step counts
 * its own tries, which are not the attempts of the run its agent is on.
 */
export interface WorkGap {
  readonly kind: "earlier_attempts" | "earlier_step_attempts";
  readonly count: number;
}

/** Where the node's records can be opened and steered, when the viewer already may. */
export interface WorkTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Set for a thread read through a linked environment instead of opened there. */
  readonly linkedLabel?: string;
}

/** One orchestration run. A continuation has its own run ID, so it stays its own entry. */
export interface WorkRun {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus | "unknown";
  readonly requestedAtMs: number | null;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly queuePosition: number | null;
  /** Null until the thread's own detail is loaded; its attempts are unknown, not absent. */
  readonly attempts: ReadonlyArray<WorkAttempt> | null;
}

export interface WorkNode {
  readonly key: string;
  readonly parentKey: string | null;
  /** The environment the work runs in, whose permissions and connection decide what can be read. */
  readonly environmentId: EnvironmentId;
  /** Only agents count toward a branch's size. */
  readonly kind: "agent" | "step" | "workflow";
  readonly relation: WorkRelation;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly driver: ProviderDriverKind | null;
  readonly model: string | null;
  readonly target: WorkTarget | null;
  readonly phase: WorkPhase;
  /** The agent said it finished. This is its own report, not a verified result. */
  readonly reportedDone: boolean;
  readonly currentTask: string | null;
  readonly questions: ReadonlyArray<WorkQuestion>;
  readonly failure: string | null;
  /** The category recorded with the failure; never read out of its text or a trace. */
  readonly failureClass: OrchestrationV2ProviderFailureClass | null;
  readonly gaps: ReadonlyArray<WorkGap>;
  readonly checks: ReadonlyArray<WorkCheck>;
  /**
   * The request's runs, oldest first. Empty for work with no orchestration run of its own, which
   * no run metric or lookup covers.
   */
  readonly runs: ReadonlyArray<WorkRun>;
  /** The one of `runs` that `phase` describes. A later wake can already be queued behind it. */
  readonly currentRunId: RunId | null;
  /** The workflow agent step this is, whose run only that workflow's own host can resolve. */
  readonly workflowStep: {
    readonly environmentId: EnvironmentId;
    readonly workflowRunId: string;
    readonly step: string;
    readonly attempt: number;
  } | null;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly changedAtMs: number | null;
}

/** A dependency some record names from both ends. Timing never produces one. */
export interface WorkLink {
  readonly fromKey: string;
  readonly toKey: string;
  readonly meaning: "required_by_review";
}

export interface WorkGraph {
  readonly leadKey: string;
  /** The lead, or the workflow run it is a step of once that run is loaded. */
  readonly rootKey: string;
  readonly nodes: ReadonlyMap<string, WorkNode>;
  readonly childKeys: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly links: ReadonlyArray<WorkLink>;
  /** Nodes whose parent no record names; history still reaches them. */
  readonly unlinkedKeys: ReadonlyArray<string>;
  /** Some of the request's agents may be missing, so every count is a lower bound. */
  readonly partial: boolean;
}

const NO_KEYS: ReadonlyArray<string> = [];

export function buildWorkGraph(input: {
  readonly leadKey: string;
  readonly nodes: ReadonlyArray<WorkNode>;
  readonly links: ReadonlyArray<WorkLink>;
  readonly partial: boolean;
}): WorkGraph {
  const nodes = new Map<string, WorkNode>();
  // The first record of a key wins, so an agent reached twice is still one agent.
  for (const node of input.nodes) if (!nodes.has(node.key)) nodes.set(node.key, node);
  const childKeys = new Map<string, string[]>();
  const unlinkedKeys: string[] = [];
  const rootKey = workPath({ nodes }, input.leadKey)[0]?.key ?? input.leadKey;
  const parentOf = (node: WorkNode) =>
    node.parentKey === null ? undefined : nodes.get(node.parentKey);
  for (const node of nodes.values()) {
    const parent = parentOf(node);
    if (parent !== undefined && parent.key !== node.key) {
      const siblings = childKeys.get(parent.key);
      if (siblings) siblings.push(node.key);
      else childKeys.set(parent.key, [node.key]);
    } else if (node.key !== rootKey) {
      unlinkedKeys.push(node.key);
    }
  }
  return {
    leadKey: input.leadKey,
    rootKey,
    nodes,
    childKeys,
    links: input.links.filter(
      (link) => link.fromKey !== link.toKey && nodes.has(link.fromKey) && nodes.has(link.toKey),
    ),
    unlinkedKeys,
    partial: input.partial,
  };
}

export const workChildren = (graph: WorkGraph, key: string): ReadonlyArray<string> =>
  graph.childKeys.get(key) ?? NO_KEYS;

/** The node and everything recorded under it, each once. */
export function workBranch(graph: WorkGraph, key: string): ReadonlyArray<WorkNode> {
  const seen = new Set<string>();
  const queue = [key];
  const members: WorkNode[] = [];
  for (const next of queue) {
    const node = graph.nodes.get(next);
    if (node === undefined || seen.has(next)) continue;
    seen.add(next);
    members.push(node);
    queue.push(...workChildren(graph, next));
  }
  return members;
}

/** From the root down to `key`, for the path back to the request. */
export function workPath(graph: Pick<WorkGraph, "nodes">, key: string): ReadonlyArray<WorkNode> {
  const path: WorkNode[] = [];
  const seen = new Set<string>();
  let node = graph.nodes.get(key);
  while (node !== undefined && !seen.has(node.key)) {
    seen.add(node.key);
    path.unshift(node);
    node = node.parentKey === null ? undefined : graph.nodes.get(node.parentKey);
  }
  return path;
}

/** Where going up from `key` leads: its parent, or the request when no record links the two. */
export function workReturnKey(graph: WorkGraph, key: string): string | null {
  if (key === graph.rootKey) return null;
  const parentKey = graph.nodes.get(key)?.parentKey ?? null;
  return parentKey !== null && graph.nodes.has(parentKey) ? parentKey : graph.rootKey;
}

export const currentWorkRun = (node: WorkNode): WorkRun | undefined =>
  node.runs.find((run) => run.runId === node.currentRunId);

const currentWorkChecks = (node: WorkNode): ReadonlyArray<WorkCheck> =>
  node.checks.filter((check) => check.independent && !check.superseded);

export const WORK_STATUSES = [
  "question",
  "failure",
  "gap",
  "pending",
  "unchecked",
  "passed",
] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** Every status that applies: a failed check does not hide the same agent's open question. */
export function workStatuses(node: WorkNode): ReadonlySet<WorkStatus> {
  const statuses = new Set<WorkStatus>();
  const checks = currentWorkChecks(node);
  if (node.questions.length > 0) statuses.add("question");
  if (node.failure !== null || checks.some((check) => check.result === "failed")) {
    statuses.add("failure");
  }
  if (node.gaps.length > 0 || node.phase === "unknown") statuses.add("gap");
  if (isPendingWorkPhase(node.phase) || checks.some((check) => check.result === "pending")) {
    statuses.add("pending");
  }
  if (checks.some((check) => check.result === "passed")) statuses.add("passed");
  if (
    node.reportedDone &&
    !checks.some((check) => check.result === "passed" || check.result === "failed")
  ) {
    statuses.add("unchecked");
  }
  return statuses;
}

export type WorkTone = "failure" | "question" | "gap" | "live" | "neutral" | "passed";

const toneOf = (applies: (status: WorkStatus) => boolean, single: boolean): WorkTone =>
  applies("failure")
    ? "failure"
    : applies("question")
      ? "question"
      : applies("gap")
        ? "gap"
        : single && applies("passed")
          ? "passed"
          : applies("pending")
            ? "live"
            : "neutral";

export interface WorkBranchSummary {
  /** Agents in the branch, each counted once however many statuses it has. */
  readonly agentCount: number;
  /** How many members each status applies to; an agent can be in several. */
  readonly counts: Readonly<Record<WorkStatus, number>>;
  readonly tone: WorkTone;
}

function summarize(graph: WorkGraph, nodes: ReadonlyArray<WorkNode>): WorkBranchSummary {
  const members = nodes.map((node) => ({ node, statuses: workStatuses(node) }));
  // A step or workflow is pending for the work under it, so that work is what counts.
  const pendingBelow = new Set<string>();
  for (const { node, statuses } of members) {
    if (!statuses.has("pending")) continue;
    let parentKey = node.parentKey;
    while (parentKey !== null && !pendingBelow.has(parentKey)) {
      pendingBelow.add(parentKey);
      parentKey = graph.nodes.get(parentKey)?.parentKey ?? null;
    }
  }
  const counts = { question: 0, failure: 0, gap: 0, pending: 0, unchecked: 0, passed: 0 };
  let agentCount = 0;
  for (const { node, statuses } of members) {
    if (node.kind === "agent") agentCount += 1;
    for (const status of statuses) {
      if (status === "pending" && node.kind !== "agent" && pendingBelow.has(node.key)) continue;
      counts[status] += 1;
    }
  }
  return { agentCount, counts, tone: toneOf((status) => counts[status] > 0, members.length === 1) };
}

/**
 * Counts over the whole branch, not the page on screen. A branch never reads as passed: its checks
 * are its members' own, and the group itself has none.
 */
export const summarizeWorkBranch = (graph: WorkGraph, key: string): WorkBranchSummary =>
  summarize(graph, workBranch(graph, key));

/** Counts over everything known of the request, including work no record links to it. */
export const summarizeWork = (graph: WorkGraph): WorkBranchSummary =>
  summarize(graph, [...graph.nodes.values()]);

/** What the node's own state calls for, apart from anything under it. */
export function workNodeTone(node: WorkNode): WorkTone {
  const statuses = workStatuses(node);
  return toneOf((status) => statuses.has(status), true);
}

export interface WorkPage {
  readonly keys: ReadonlyArray<string>;
  readonly page: number;
  readonly pageCount: number;
  readonly first: number;
  readonly total: number;
}

export function pageOf(keys: ReadonlyArray<string>, page: number, size: number): WorkPage {
  const pageCount = Math.max(1, Math.ceil(keys.length / size));
  const clamped = Math.min(Math.max(0, page), pageCount - 1);
  return {
    keys: keys.slice(clamped * size, (clamped + 1) * size),
    page: clamped,
    pageCount,
    first: clamped * size,
    total: keys.length,
  };
}

/** The page that shows `key`, so an off-page problem opens where it sits. */
export function pageShowing(keys: ReadonlyArray<string>, key: string, size: number): number {
  return Math.max(0, Math.floor(keys.indexOf(key) / size));
}

export interface WorkShortcut {
  readonly nodeKey: string;
  readonly status: "question" | "failure" | "gap";
}

/** Every problem in the request, whatever page or level it is on: decisions first, then failures. */
export function workShortcuts(graph: WorkGraph): ReadonlyArray<WorkShortcut> {
  const nodes = [...graph.nodes.values()].map((node) => ({ node, statuses: workStatuses(node) }));
  return (["question", "failure", "gap"] as const).flatMap((status) =>
    nodes.flatMap(({ node, statuses }) =>
      statuses.has(status) ? [{ nodeKey: node.key, status }] : [],
    ),
  );
}

export type WorkEvidence =
  | { readonly kind: "failed"; readonly check: WorkCheck }
  | { readonly kind: "passed"; readonly check: WorkCheck }
  | { readonly kind: "unchecked" }
  | { readonly kind: "none" };

/** The evidence to put beside the agent's own report. A failure outranks any pass. */
export function workEvidence(node: WorkNode): WorkEvidence {
  const checks = currentWorkChecks(node);
  const failed = checks.findLast((check) => check.result === "failed");
  if (failed !== undefined) return { kind: "failed", check: failed };
  const passed = checks.findLast((check) => check.result === "passed");
  if (passed !== undefined) return { kind: "passed", check: passed };
  return node.reportedDone ? { kind: "unchecked" } : { kind: "none" };
}
