import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import { v2Now, v2Projection, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import { threadWorkKey, type WorkSources } from "./sources.ts";

type Projection = OrchestrationV2ThreadProjection;
type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

export const environmentId = EnvironmentId.make("env");
export const leadId = v2ThreadShell.id;
export const leadKey = threadWorkKey(leadId);
/** Host epoch ms of the fixtures' start; every offset below is in minutes from it. */
export const startMs = DateTime.toEpochMillis(v2Now);
export const minute = 60_000;
export const at = (minutes: number) => DateTime.makeUnsafe(startMs + minutes * minute);

const providerThreadId = ProviderThreadId.make("provider-thread");

export const run = (
  id: string,
  overrides: Partial<Projection["runs"][number]> = {},
): Projection["runs"][number] => ({
  id: RunId.make(id),
  threadId: leadId,
  ordinal: 1,
  providerInstanceId: v2ThreadShell.providerInstanceId,
  modelSelection: v2ThreadShell.modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`${id}-message`),
  rootNodeId: NodeId.make(`${id}-root`),
  activeAttemptId: RunAttemptId.make(`${id}-attempt-1`),
  status: "running",
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

export const attempt = (
  runId: string,
  ordinal: number,
  overrides: Partial<Projection["attempts"][number]> = {},
): Projection["attempts"][number] => ({
  id: RunAttemptId.make(`${runId}-attempt-${ordinal}`),
  runId: RunId.make(runId),
  attemptOrdinal: ordinal,
  rootNodeId: NodeId.make(`${runId}-root`),
  providerInstanceId: v2ThreadShell.providerInstanceId,
  providerThreadId,
  providerTurnId: null,
  reason: ordinal === 1 ? "initial" : "retry",
  status: "running",
  startedAt: at(0),
  completedAt: null,
  ...overrides,
});

const itemBase = (runId: string, id: string, minutes: number) => ({
  id: TurnItemId.make(id),
  threadId: leadId,
  runId: RunId.make(runId),
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: Math.round(minutes * 10) + 1,
  title: null,
  startedAt: at(minutes),
  completedAt: at(minutes),
  updatedAt: at(minutes),
  status: "completed" as const,
});

export const requestItem = (runId: string, text = "Keep drafts after a reconnect") => ({
  ...itemBase(runId, `${runId}-message`, 0),
  type: "user_message" as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
  messageId: MessageId.make(`${runId}-message`),
  inputIntent: "turn_start" as const,
  text,
  attachments: [],
});

export const editItem = (runId: string, id: string, minutes: number) => ({
  ...itemBase(runId, id, minutes),
  type: "file_change" as const,
  fileName: `${id}.ts`,
});

export const commandItem = (
  runId: string,
  id: string,
  minutes: number,
  overrides: Partial<CommandItem> = {},
): CommandItem => ({
  ...itemBase(runId, id, minutes),
  type: "command_execution",
  input: "vp test",
  status: "running",
  completedAt: null,
  ...overrides,
});

export function projection(
  overrides: Partial<Omit<Projection, "turnItems">> & {
    readonly items?: ReadonlyArray<OrchestrationV2TurnItem>;
  } = {},
): Projection {
  const { items = [], ...rest } = overrides;
  return {
    ...v2Projection,
    runs: [run("lead-run")],
    attempts: [attempt("lead-run", 1)],
    ...rest,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    })),
  };
}

export const childShell = (
  id: string,
  parentId: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  createdBy: "agent",
  creationSource: "mcp",
  lineage: {
    rootThreadId: leadId,
    parentThreadId: ThreadId.make(parentId),
    relationshipToParent: "subagent",
  },
  latestRunId: RunId.make(`${id}-run`),
  latestRunRequestedAt: at(1),
  latestRunStartedAt: at(1),
  latestRunCompletedAt: at(9),
  status: "completed",
  createdAt: at(1),
  updatedAt: at(9),
  ...overrides,
});

/** An opened agent's own detail: one run of its own, unless `overrides` says otherwise. */
export const childDetail = (
  id: string,
  overrides: Parameters<typeof projection>[0] = {},
): Projection => {
  const base = projection({
    runs: [run(`${id}-run`, { threadId: ThreadId.make(id) })],
    attempts: [attempt(`${id}-run`, 1)],
    items: [requestItem(`${id}-run`)],
    ...overrides,
  });
  const { title, createdBy, creationSource, lineage } = childShell(id, leadId);
  return {
    ...base,
    thread: { ...base.thread, id: ThreadId.make(id), title, createdBy, creationSource, lineage },
  };
};

export const question = (id: string) => ({
  id: RuntimeRequestId.make(id),
  kind: "user_input" as const,
  createdAt: at(5),
  blocking: true,
});

export const pullRequest = (
  number: number,
  checksState: "passing" | "failing" | "pending",
  syncedMinutes = 10,
): NonNullable<OrchestrationV2ThreadShell["pullRequests"]>[number] => ({
  host: "github.com",
  repository: "jbk/drafts",
  number,
  url: `https://github.com/jbk/drafts/pull/${number}`,
  source: "created",
  linkedAt: DateTime.formatIso(at(2)),
  stack: null,
  snapshot: {
    state: "open",
    title: "Keep drafts",
    headBranch: "drafts",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: DateTime.formatIso(at(syncedMinutes)),
    checksState,
  },
});

export const nativeTask = (
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId: leadId,
  runId: RunId.make("lead-run"),
  parentNodeId: NodeId.make("lead-run-root"),
  origin: "provider_native",
  createdBy: "agent",
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: v2ThreadShell.providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: id,
  title: id,
  model: null,
  status: "running",
  result: null,
  startedAt: at(2),
  completedAt: null,
  updatedAt: at(2),
  ...overrides,
});

/**
 * The approved example's shape: a lead, three teams of 40, and 12 direct assignments under
 * Web → Sync. 121 agents through 120 recorded delegations.
 */
export function largeRunShells(): ReadonlyArray<OrchestrationV2ThreadShell> {
  const shells: OrchestrationV2ThreadShell[] = [];
  let order = 0;
  const add = (id: string, parentId: string, title: string) => {
    order += 1;
    shells.push(childShell(id, parentId, { title, createdAt: at(1 + order / 1_000) }));
  };
  const branch = (id: string, sizes: ReadonlyArray<number>) => {
    const [size, ...rest] = sizes;
    for (let index = 0; index < (size ?? 0); index += 1) {
      const childId = `${id}-${index}`;
      add(childId, id, childId);
      branch(childId, rest);
    }
  };
  for (const team of ["web", "android", "desktop"]) {
    add(team, leadId, team);
    for (const area of ["recovery", "sync", "composer"]) {
      const id = `${team}-${area}`;
      add(id, team, area);
      // Sync hands its checks out directly; the other areas go through three case leads.
      branch(id, id === "web-sync" ? [12] : [3, 3]);
    }
  }
  return shells;
}

export const sources = (overrides: Partial<WorkSources> = {}): WorkSources => ({
  environmentId,
  threadId: leadId,
  leadShell: { ...v2ThreadShell, status: "running", activeRunId: RunId.make("lead-run") },
  details: new Map([[leadId, projection({ items: [requestItem("lead-run")] })]]),
  shells: [],
  familyComplete: true,
  ...overrides,
});
