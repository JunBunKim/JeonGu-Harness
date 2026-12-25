import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell as Shell } from "@t3tools/contracts/orchestrationV2";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { selectListeningProposalCards } from "@t3tools/shared/proposalReply";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "./ProjectionStore.ts";

/** The cards typed text can answer now, read before the thread's lock and again inside it. */
export const read = Effect.fn("ListeningProposalCards.read")(function* <E>(
  threads: {
    readonly getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter?: ProjectionStore.ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionStore.ProjectionRecords<K>, E>;
    readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<Shell | null, E>;
  },
  threadId: ThreadId,
) {
  const pending = { runtimeRequestStatuses: ["pending"] } as const;
  const live = yield* threads.getThreadRecords(threadId, ["runs", "runtimeRequests"], pending);
  const latest = latestExecutedRun(live.runs.filter((run) => run.status !== "rolled_back"));
  if (latest === null) return [];
  const queued = live.runs.filter((run) => run.status === "queued");
  const shown = yield* threads.getThreadRecords(threadId, ["turnItems", "messages"], {
    turnItemRunIds: [latest.id],
    turnItemTypes: ["system_notice", "user_message"],
    messageIds: queued.map((run) => run.userMessageId),
  });
  const shell = yield* threads.getThreadShell(threadId);
  const iso = (at: DateTime.Utc | null) => at && DateTime.formatIso(at);
  const held = shown.messages.filter(({ createdBy }) => createdBy === "user");
  return selectListeningProposalCards({
    threadId,
    items: shown.turnItems.map((item) => ({ item: { ...item, startedAt: iso(item.startedAt) } })),
    runtimeRequests: live.runtimeRequests,
    hasPendingSecretRequest: shell?.pendingRuntimeRequest?.userOnly === true,
    heldQueuedUserMessages: held.map(({ createdAt }) => ({ createdAt: iso(createdAt) })),
  });
});
