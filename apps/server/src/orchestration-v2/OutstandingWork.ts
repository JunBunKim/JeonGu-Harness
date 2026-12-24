/** Child work still running when a delegated task's answer was recorded, and how it ended. */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2OutstandingWork,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

export type OutstandingItem = OrchestrationV2OutstandingWork["items"][number];

interface ChildWork {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks" | "updatedAt">
  >;
}

/** The child answered this task, and work it left open still runs. */
export const answeredWithWorkOpen = (
  task: Pick<OrchestrationV2Subagent, "result" | "outstandingWork">,
): boolean => task.result !== null && task.outstandingWork?.state === "pending";

const MAX_LABEL_CHARS = 120;
const MAX_LISTED_ITEMS = 5;

const label = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= MAX_LABEL_CHARS ? line : `${line.slice(0, MAX_LABEL_CHARS - 1)}…`;
};

const itemRecording = (
  task: OrchestrationV2PendingBackgroundTask,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
) => {
  const key = task.nativeItemId ?? task.taskId;
  return items.find((row) =>
    task.itemId === undefined
      ? row.id === key || row.nativeItemRef?.nativeId === key
      : row.id === task.itemId,
  );
};

/**
 * The runs that started the work a provider wake reports. Adapters list ended work until its wake
 * is handled, so when any listed work has ended, the wake is not for work that still runs.
 */
export function wokenWorkRunIds(
  providerThreads: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">>,
  activeItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<RunId> {
  const held = providerThreads
    .flatMap((thread) => thread.pendingBackgroundTasks ?? [])
    .filter((task) => backgroundWorkHoldsCompletion([task]));
  const ended = held.filter((task) => itemRecording(task, activeItems) === undefined);
  return new Set(
    (ended.length > 0 ? ended : held).flatMap((task) =>
      task.runId === undefined ? [] : [task.runId],
    ),
  );
}

/** The work `delegatedTaskProgress` waits on, for the runs `ownsRun` accepts. */
export function heldChildWork(
  child: ChildWork,
  ownsRun: (runId: OrchestrationV2Subagent["runId"] | undefined) => boolean,
  activeItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
): ReadonlyArray<OutstandingItem> {
  const tasks = child.subagents.filter(
    (task) => ownsRun(task.runId) && subagentHoldsCompletion(task),
  );
  const background = child.providerThreads.flatMap((thread) =>
    (thread.pendingBackgroundTasks ?? []).filter(
      (task) =>
        ownsRun(task.runId) &&
        backgroundWorkHoldsCompletion([task]) &&
        // A running native subagent is also in its provider's roster. Once it ends, the roster
        // still lists it until its wake reaches the child.
        !tasks.some((row) => row.nativeTaskRef?.nativeId === task.taskId),
    ),
  );
  return [
    ...tasks.map((task) => ({
      id: task.id,
      kind: "subagent" as const,
      label: label(task.title ?? task.prompt),
      status: "running" as const,
    })),
    ...background.map((task) => {
      const item = itemRecording(task, activeItems);
      const itemId = item?.id ?? task.itemId;
      return {
        id: task.taskId,
        kind: task.kind,
        label: label(
          task.description ??
            task.command ??
            (item?.type === "command_execution" ? item.input : task.taskId),
        ),
        ...(itemId === undefined ? {} : { itemId }),
        status: "running" as const,
      };
    }),
  ];
}

const endedStatus = (
  status: OrchestrationV2Subagent["status"] | OrchestrationV2TurnItem["status"],
): OutstandingItem["status"] => {
  switch (status) {
    case "idle":
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "pending":
    case "running":
    case "waiting":
      return "unknown";
  }
};

/** `items` brought up to date with what the child still holds and how the rest ended. */
export function advanceOutstandingItems(
  items: ReadonlyArray<OutstandingItem>,
  held: ReadonlyArray<OutstandingItem>,
  child: ChildWork,
  endedItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OutstandingItem> {
  const heldIds = new Set(held.map((item) => item.id));
  const known = new Set(items.map((item) => item.id));
  const rosterReadAt = child.providerThreads
    .map((thread) => thread.updatedAt)
    .reduce<DateTime.Utc | undefined>(
      (latest, at) => (latest === undefined || DateTime.isGreaterThan(at, latest) ? at : latest),
      undefined,
    );
  return [
    ...items.map((item): OutstandingItem => {
      if (heldIds.has(item.id)) {
        const { endedAt: _endedAt, ...open } = item;
        return { ...open, status: "running" };
      }
      if (item.status !== "running") return item;
      const record =
        child.subagents.find(
          (task) => task.id === item.id || task.nativeTaskRef?.nativeId === item.id,
        ) ?? endedItems.find((row) => row.id === item.itemId);
      const status = record === undefined ? "unknown" : endedStatus(record.status);
      const endedAt = (status === "unknown" ? undefined : record?.completedAt) ?? rosterReadAt;
      return {
        ...item,
        status,
        ...(endedAt === undefined ? {} : { endedAt: DateTime.formatIso(endedAt) }),
      };
    }),
    ...held.filter((item) => !known.has(item.id)),
  ];
}

/**
 * Work that ended without completing and keeps the answer from being used. Only an answer from a
 * run that started after the work ended can account for it; a run that says nothing new does not.
 */
export function unhandledItems(
  items: ReadonlyArray<OutstandingItem>,
  answeredBy: Pick<OrchestrationV2Run, "startedAt"> | undefined,
): ReadonlyArray<OutstandingItem> {
  const startedAt = answeredBy?.startedAt;
  return items.filter(
    (item) =>
      item.status !== "completed" &&
      item.status !== "running" &&
      (startedAt == null ||
        item.endedAt === undefined ||
        DateTime.toEpochMillis(startedAt) < Date.parse(item.endedAt)),
  );
}

const listed = (items: ReadonlyArray<string>) =>
  items.length <= MAX_LISTED_ITEMS
    ? items.join("; ")
    : `${items.slice(0, MAX_LISTED_ITEMS).join("; ")}; and ${items.length - MAX_LISTED_ITEMS} more`;

/** What a parent must know beside an answer whose child work is still open. */
export function pendingWorkNotice(work: OrchestrationV2OutstandingWork): string {
  const running = work.items.filter((item) => item.status === "running").map((item) => item.label);
  return (
    `Still running in that child thread: ${running.length === 0 ? "a follow-up turn" : listed(running)}. ` +
    "This answer cannot authorize a merge or certify completion until that work ends. " +
    "You are woken again only if the child changes its answer. To use it for either, first call t3_thread_wait on the child thread with untilDelegatedWorkSettled, then task_status."
  );
}

export function failedWorkNotice(items: ReadonlyArray<OutstandingItem>): string {
  const ended = items.map(
    (item) => `${item.label} (${item.status === "unknown" ? "no recorded outcome" : item.status})`,
  );
  return (
    `Child work still running when this was answered did not finish: ${listed(ended)}. ` +
    "This answer cannot authorize a merge or certify completion until the child confirms it (t3_thread_send) or a new review replaces it."
  );
}
