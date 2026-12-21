import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Fixtures from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

it.effect("guards against early replacement and late abandoned session reports", () =>
  Effect.gen(function* () {
    yield* createThread;
    const sink = yield* EventSink.EventSinkV2;
    const { ingestNormalized } = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const { getThreadProjection } = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider");
    const base = Fixtures.makeProviderThread(threadId, providerThreadId, now);
    const { driver, providerInstanceId } = base;
    const native = (nativeId: string, refDriver = driver) => ({
      ...base,
      nativeThreadRef: { driver: refDriver, nativeId, strength: "strong" as const },
    });
    const report = (providerThread: typeof base) =>
      ingestNormalized({
        threadId,
        providerInstanceId,
        providerSessionId: ProviderSessionId.make("session"),
        event: { type: "provider_thread.updated", driver, providerThread, sessionScoped: true },
      });
    const activeAttemptId = RunAttemptId.make("current");
    const run = Fixtures.makeRun(threadId, originRunId, now, {
      providerThreadId,
      activeAttemptId,
      status: "starting",
    });
    yield* sink.write({ events: [Fixtures.runEvent("start", "run.created", run)] });
    yield* report(base);
    yield* report(native("native-0"));
    const before = yield* sink.latestSequence();
    const replacement = { ...native("native-1"), status: "active" as const };
    const rolloverEpoch = {
      threadId,
      providerThreadId,
      threadRunId: run.id,
      previousNativeThreadId: "native-0",
      newNativeThreadId: "native-1",
      triggerTokens: 210000,
      thresholdTokens: 180000,
    };
    const write = {
      threadId,
      runId: run.id,
      activeAttemptId,
      expectedStatus: "starting" as const,
      rolloverEpoch,
      events: [
        Fixtures.providerThreadUpdatedEvent("replace", replacement),
        Fixtures.runEvent("running", "run.updated", { ...run, status: "running" }),
      ],
    };
    assert.isEmpty(yield* report(replacement));
    const stale = { ...write, activeAttemptId: RunAttemptId.make("stale") };
    assert.isFalse((yield* sink.writeIfRunCurrent(stale)).committed);
    const integrity = {
      sourceWorkspacePath: "/a",
      targetWorkspacePath: "/b",
      sourceRuntimeMode: "auto",
      targetRuntimeMode: "auto",
      sourceInteractionMode: "default",
      targetInteractionMode: "default",
      senderThreadId: "native-0",
      recipientThreadId: "native-1",
    } as const;
    const invalid = { ...write, rolloverEpoch: { ...rolloverEpoch, integrity } };
    const error = yield* Effect.flip(sink.writeIfRunCurrent(invalid));
    assert.equal(error._tag, "EventSinkWriteError");
    const pending = yield* getThreadProjection(threadId);
    assert.equal(pending.providerThreads[0]?.nativeThreadRef?.nativeId, "native-0");
    assert.equal(pending.runs[0]?.status, "starting");
    assert.equal(yield* sink.latestSequence(), before);
    assert.isEmpty(yield* sql`SELECT epoch FROM jeongu_rollover_epochs`);

    assert.isTrue((yield* sink.writeIfRunCurrent(write)).committed);
    assert.isEmpty(yield* report(native("native-0")));
    assert.isEmpty(yield* report(native("native-1", ProviderDriverKind.make("other"))));
    assert.isEmpty(yield* report(base));
    const running = yield* getThreadProjection(threadId);
    assert.equal(running.providerThreads[0]?.nativeThreadRef?.nativeId, "native-1");
    assert.equal(running.runs[0]?.status, "running");
    assert.deepEqual(yield* sql`SELECT epoch FROM jeongu_rollover_epochs`, [{ epoch: 1 }]);
    const usage = { usedTokens: 42 };
    yield* report({ ...replacement, contextUsage: usage });
    const updated = yield* getThreadProjection(threadId);
    assert.deepEqual(updated.providerThreads[0]?.contextUsage, usage);
  }).pipe(Effect.provide(layer)),
);
