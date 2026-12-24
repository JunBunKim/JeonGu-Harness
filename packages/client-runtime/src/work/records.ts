import type {
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { mSource, msg, type M } from "gt-i18n";

import type { ThreadStructure, ThreadStructureTurnItem } from "../state/models.ts";
import { formatSubagentDisplayTitle } from "../state/subagentDisplay.ts";
import { promptTitle } from "../state/subagentRuntime.ts";
import type { ThreadHistoryMeta } from "../state/threadHistoryMerge.ts";
import { commandDisplayText } from "../work-log/commandLabel.ts";
import type { WorkGraph, WorkNode } from "./graph.ts";
import { epochMs } from "./threadWork.ts";

export type WorkRecordKind =
  | "request"
  | "instruction"
  | "message"
  | "report"
  | "plan"
  | "question"
  | "approval"
  | "command"
  | "edit"
  | "search"
  | "tool"
  | "agent"
  | "diff"
  | "check"
  | "failure"
  | "handoff"
  | "fork"
  | "notice"
  | "lifecycle";

export const WORK_RECORD_LABELS: Readonly<Record<WorkRecordKind, string>> = {
  request: msg("Request"),
  instruction: msg("Instruction"),
  message: msg("Message"),
  report: msg("Agent report"),
  plan: msg("Plan"),
  question: msg("Question"),
  approval: msg("Approval"),
  command: msg("Command"),
  edit: msg("Edit"),
  search: msg("Search"),
  tool: msg("Tool"),
  agent: msg("Agent"),
  diff: msg("Diff"),
  check: msg("Check"),
  failure: msg("Failure"),
  handoff: msg("Handoff"),
  fork: msg("Fork"),
  notice: msg("Notice"),
  lifecycle: msg("Status"),
};

export interface WorkRecord {
  readonly key: string;
  readonly nodeKey: string;
  readonly kind: WorkRecordKind;
  readonly atMs: number;
  readonly endMs: number | null;
  readonly title: string;
  /** More of the same record's own text, when the title cut it. */
  readonly detail: string | null;
  readonly state: "live" | "failed" | "done";
  /** The row to open in its thread; null for a record read from a summary. */
  readonly source: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | null;
  readonly runId: RunId | null;
  readonly attemptId: RunAttemptId | null;
  readonly requestId: RuntimeRequestId | null;
  /** The agent this record started or moved work to. */
  readonly opensThreadId: ThreadId | null;
  /** A check that a later version of the work has outdated. */
  readonly superseded: boolean;
}

const TITLE_LIMIT = 160;
const DETAIL_LIMIT = 4_000;

const cut = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  // Two more characters than kept, so the cut sees what follows it and never splits a pair.
  const characters = Array.from(text.slice(0, limit + 2));
  return `${characters.slice(0, graphemeCutIndex(characters, characters.length - 2)).join("")}…`;
};

/** One line for the row, and the text itself when that line leaves some of it out. */
function describe(text: string): Pick<WorkRecord, "title" | "detail"> {
  const trimmed = text.trim();
  const line = trimmed.split("\n", 1)[0]!.trim();
  const title = cut(line, TITLE_LIMIT);
  return { title, detail: title === trimmed ? null : cut(trimmed, DETAIL_LIMIT) };
}

interface ItemRecord {
  readonly kind: WorkRecordKind;
  readonly text: string;
  readonly requestId?: RuntimeRequestId;
  readonly opensThreadId?: ThreadId | null;
}

/** Null for private reasoning, which Work never shows. */
function itemRecord(
  item: ThreadStructureTurnItem,
  messageText: (messageId: string) => string,
  resolve: M,
): ItemRecord | null {
  switch (item.type) {
    case "reasoning":
      return null;
    case "user_message":
      return {
        kind: item.createdBy === "user" ? "request" : "instruction",
        text: item.text || messageText(item.messageId),
      };
    case "assistant_message":
      return {
        kind: item.phase === "final_answer" ? "report" : "message",
        text: messageText(item.messageId),
      };
    case "proposed_plan":
      return { kind: "plan", text: item.markdown };
    case "todo_list":
      return {
        kind: "plan",
        text:
          item.explanation ??
          resolve(
            msg`${{ done: item.steps.filter((step) => step.status === "completed").length }} of ${{ total: item.steps.length }} steps done`,
          ),
      };
    case "user_input_request":
      return {
        kind: "question",
        text: item.questions.map((question) => question.question).join("\n"),
        requestId: item.requestId,
      };
    case "approval_request":
      return {
        kind: "approval",
        text: item.reason ?? item.prompt ?? item.title ?? resolve(msg("Approval requested")),
        requestId: item.requestId,
      };
    case "secret_request":
    case "link_request":
    case "feedback_request":
    case "handoff_request":
      return { kind: "question", text: item.title ?? resolve(msg("Waiting for you in the chat")) };
    case "file_change":
      return { kind: "edit", text: item.fileName };
    case "command_execution":
      return { kind: "command", text: item.description ?? commandDisplayText(item.input) };
    case "file_search":
      return { kind: "search", text: item.pattern ?? item.title ?? resolve(msg("Searched files")) };
    case "web_search":
      return {
        kind: "search",
        text: item.patterns?.join(", ") || item.title || resolve(msg("Searched the web")),
      };
    case "checkpoint":
      return {
        kind: "diff",
        text: resolve(
          msg`Files changed: ${{ count: item.filesTotal?.count ?? item.files.length }}`,
        ),
      };
    case "run_interrupt_request":
    case "run_interrupt_result":
      return { kind: "lifecycle", text: item.message };
    case "system_notice":
      return { kind: "notice", text: item.message };
    case "notification":
      return { kind: "notice", text: item.summary };
    case "error":
      return { kind: "failure", text: item.failure.message };
    case "compaction":
      return { kind: "notice", text: resolve(msg("Context compacted")) };
    case "handoff":
      return { kind: "handoff", text: item.toModel ?? resolve(msg("Moved to another provider")) };
    case "fork":
      return {
        kind: "fork",
        text: item.title ?? resolve(msg("Forked this thread")),
        opensThreadId: item.targetThreadId,
      };
    case "thread_created":
      return {
        kind: "agent",
        text: item.title ?? resolve(msg("Started a thread")),
        opensThreadId: item.targetThreadId,
      };
    case "subagent":
      return {
        kind: "agent",
        text: item.title
          ? formatSubagentDisplayTitle(item.title)
          : promptTitle(item.prompt) || resolve(msg("Agent")),
        opensThreadId: item.childThreadId,
      };
    case "dynamic_tool":
      return { kind: "tool", text: item.title ?? item.toolName ?? resolve(msg("Tool")) };
  }
}

/** The loaded, permitted rows of `runIds` in the thread's own order. */
export function threadWorkRecords(input: {
  readonly nodeKey: string;
  readonly projection: ThreadStructure;
  readonly runIds: ReadonlySet<string>;
  readonly resolve?: M;
}): ReadonlyArray<WorkRecord> {
  const { nodeKey, projection, runIds } = input;
  const resolve = input.resolve ?? mSource;
  const messages = new Map(projection.messages.map((message) => [message.id as string, message]));
  const attemptByTurn = new Map(
    projection.providerTurns.map((turn) => [turn.id, turn.runAttemptId]),
  );
  const records: WorkRecord[] = [];
  for (const { item, sourceThreadId, sourceItemId } of projection.visibleTurnItems) {
    if (item.runId === null || !runIds.has(item.runId)) continue;
    const row = itemRecord(item, (id) => messages.get(id)?.text ?? "", resolve);
    if (row === null) continue;
    const { title, detail } = describe(row.text);
    if (title === "") continue;
    const atMs =
      epochMs(item.startedAt) ??
      ("updatedAt" in item ? epochMs(item.updatedAt) : null) ??
      epochMs(item.completedAt);
    if (atMs === null) continue;
    records.push({
      key: `${sourceThreadId}:${sourceItemId}`,
      nodeKey,
      kind: row.kind,
      atMs,
      endMs: epochMs(item.completedAt),
      title,
      detail,
      state:
        item.status === "failed" || row.kind === "failure"
          ? "failed"
          : item.status === "running" || item.status === "waiting" || item.status === "pending"
            ? "live"
            : "done",
      source: { threadId: sourceThreadId, itemId: sourceItemId },
      runId: item.runId,
      attemptId: (item.providerTurnId && attemptByTurn.get(item.providerTurnId)) ?? null,
      requestId: row.requestId ?? null,
      opensThreadId: row.opensThreadId ?? null,
      superseded: false,
    });
  }
  const sent = new Set(
    projection.visibleTurnItems.flatMap(({ item }) =>
      item.type === "user_message" ? [item.messageId] : [],
    ),
  );
  // A queued message usually has no row of its own until its run starts.
  for (const { id: runId, status, userMessageId, requestedAt } of projection.runs) {
    const message = messages.get(userMessageId);
    const atMs = epochMs(requestedAt);
    if (status !== "queued" || !runIds.has(runId) || sent.has(userMessageId)) continue;
    if (message === undefined || atMs === null || message.text.trim() === "") continue;
    records.push({
      ...describe(message.text),
      key: `${projection.thread.id}:${userMessageId}`,
      nodeKey,
      kind: message.createdBy === "user" ? "request" : "instruction",
      atMs,
      endMs: null,
      state: "live",
      source: null,
      runId,
      attemptId: null,
      requestId: null,
      opensThreadId: null,
      superseded: false,
    });
  }
  return records;
}

const CHECK_RESULTS: Readonly<Record<WorkNode["checks"][number]["result"], string>> = {
  passed: msg("Passed"),
  failed: msg("Failed"),
  warned: msg("Warning"),
  pending: msg("Pending"),
};

/** What every node's summary records: when its runs started and ended, and its checks. */
export function summaryWorkRecords(node: WorkNode, resolve: M = mSource): WorkRecord[] {
  const base = {
    nodeKey: node.key,
    endMs: null,
    detail: null,
    source: null,
    attemptId: null,
    requestId: null,
    opensThreadId: null,
    superseded: false,
  };
  const records: WorkRecord[] = node.checks.flatMap((check) =>
    check.atMs === null
      ? []
      : [
          {
            ...base,
            key: `${node.key}:check:${check.key}`,
            kind: "check" as const,
            atMs: check.atMs,
            title: `${check.label} · ${resolve(CHECK_RESULTS[check.result])} · ${check.scope}`,
            state: check.result === "failed" ? ("failed" as const) : ("done" as const),
            runId: null,
            superseded: check.superseded,
          },
        ],
  );
  const mark = (
    key: string,
    atMs: number | null,
    title: string,
    failed: boolean,
    runId: RunId | null,
  ) => {
    if (atMs === null) return;
    records.push({
      ...base,
      key: `${node.key}:${key}`,
      kind: failed ? "failure" : "lifecycle",
      atMs,
      title: resolve(title),
      state: failed ? "failed" : "done",
      runId,
    });
  };
  const spans =
    node.runs.length > 0
      ? node.runs.map((run) => ({ ...run, key: run.runId as string }))
      : [
          {
            key: "work",
            runId: null,
            status: node.phase,
            startedAtMs: node.startedAtMs,
            endedAtMs: node.endedAtMs,
          },
        ];
  for (const span of spans) {
    mark(`${span.key}:start`, span.startedAtMs, msg("Started"), false, span.runId);
    const failed = span.status === "failed";
    const ended = failed
      ? msg("Failed")
      : span.status === "completed"
        ? node.kind === "agent"
          ? msg("Reported done")
          : msg("Completed")
        : span.status === "unknown"
          ? msg("Ended")
          : msg("Stopped");
    mark(`${span.key}:end`, span.endedAtMs, ended, failed, span.runId);
  }
  return records;
}

/** Newest first. Search covers every loaded record of the request, not only the branch on screen. */
export function searchWorkRecords(
  graph: WorkGraph,
  records: ReadonlyArray<WorkRecord>,
  query: string,
  resolve: M = mSource,
): ReadonlyArray<WorkRecord> {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return records;
  return records.filter((record) => {
    const node = graph.nodes.get(record.nodeKey);
    const text = [
      record.title,
      record.detail ?? "",
      resolve(WORK_RECORD_LABELS[record.kind]),
      node?.title ?? "",
      node?.model ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Records an opened agent still lacks, as the request that loads the next of them. */
export interface EarlierWorkPage {
  readonly node: WorkNode;
  readonly input: { readonly threadId: ThreadId; readonly gapSeamItemId?: string };
  readonly loading: boolean;
  readonly error: string | null;
}

/**
 * One page per opened agent, from the newest gap back. A gap loads only by its seam: without it the
 * loader asks for what precedes the oldest row, which can be nothing.
 */
export const earlierWorkPages = (
  nodes: ReadonlyArray<WorkNode>,
  histories: ReadonlyMap<ThreadId, ThreadHistoryMeta>,
): ReadonlyArray<EarlierWorkPage> =>
  nodes.flatMap((node) => {
    if (node.target === null || node.target.linkedLabel !== undefined) return [];
    const { threadId } = node.target;
    const history = histories.get(threadId);
    const gap = history?.gaps?.at(-1);
    if (history === undefined || (gap === undefined && !history.hasMoreHistory)) return [];
    return [
      {
        node,
        input: { threadId, ...(gap === undefined ? {} : { gapSeamItemId: gap.seamItemId }) },
        loading: history.loading,
        error: history.error,
      },
    ];
  });

export const newestFirst = (records: ReadonlyArray<WorkRecord>): ReadonlyArray<WorkRecord> =>
  records
    .map((record, index) => ({ record, index }))
    .sort((left, right) => right.record.atMs - left.record.atMs || right.index - left.index)
    .map(({ record }) => record);
