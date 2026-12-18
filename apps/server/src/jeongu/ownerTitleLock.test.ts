import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadMetadataMcp from "../mcp/ThreadMetadataMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  clearOwnerTitleLock,
  decideAutoRetitle,
  getOwnerTitleLock,
  lockOwnerThreadTitle,
} from "./ownerTitleLock.ts";

const projectId = ProjectId.make("project:owner-title-lock");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("disabled"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness() {
  const layerDatabase = Layer.provideMerge(
    Layer.effectDiscard(runMigrations()),
    NodeSqliteClient.layer({ filename: ":memory:" }),
  );
  const generateThreadTitle = vi.fn(() => Effect.succeed({ title: "Generated title" }));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "owner-title-lock" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateThreadTitle },
    },
  );
  const ts = "2026-12-18T12:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: ts,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: ts,
          updatedAt: ts,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  const layerMcp = ThreadMetadataMcp.layer.pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerDatabase, NodeCrypto.layer)),
  );
  return {
    layer: Layer.mergeAll(layerOrchestrator, layerProject, layerMcp, layerDatabase),
    generateThreadTitle,
  };
}

const seedLockedThread = (threadId: ThreadId, title: string, messageText?: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const base = { threadId, modelSelection, createdBy: "user", creationSource: "web" } as const;
    yield* threads.dispatch({
      ...base,
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      projectId,
      title,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    const messageId = MessageId.make(`msg:${threadId}`);
    if (messageText !== undefined) {
      yield* threads.dispatch({
        ...base,
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch:${threadId}`),
        messageId,
        text: messageText,
        attachments: [],
        dispatchMode: { type: "defer_start" },
      });
    }
    yield* lockOwnerThreadTitle({ threadId, title, lockedBy: "owner" });
    return messageId;
  });

const runInitialAutoTitle = (threadId: ThreadId, req: string, messageId: MessageId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const regenerator = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
    const requestId = CommandId.make(req);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId,
      regenerateTitle: true,
    });
    yield* regenerator.execute({ threadId, requestId, kind: { type: "initial", messageId } });
  });

describe("ownerTitleLock", () => {
  it.effect("persists, upserts, clears locks and decides auto-retitle eligibility", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const threadId = ThreadId.make("thread:lock:lifecycle");
      assert.isNull(yield* getOwnerTitleLock(threadId));

      const first = yield* lockOwnerThreadTitle({ threadId, title: "Pinned", lockedBy: "owner" });
      assert.deepStrictEqual(yield* getOwnerTitleLock(threadId), first);
      assert.isTrue(first.lockedAt.length > 0);

      const updated = yield* lockOwnerThreadTitle({ threadId, title: "Updated", lockedBy: "jbk" });
      assert.deepStrictEqual(yield* getOwnerTitleLock(threadId), updated);
      assert.strictEqual(updated.lockedTitle, "Updated");
      assert.strictEqual(updated.lockedBy, "jbk");

      for (const [ownerLock, isOwnerInitiated, titleRegenerationPending, expected] of [
        [updated, false, false, { allow: false, reason: "owner_locked" }],
        [null, false, true, { allow: false, reason: "regeneration_pending" }],
        [updated, true, true, { allow: true }],
        [null, false, false, { allow: true }],
      ] as const) {
        assert.deepStrictEqual(
          decideAutoRetitle({ ownerLock, isOwnerInitiated, titleRegenerationPending }),
          expected,
        );
      }

      yield* clearOwnerTitleLock(threadId);
      assert.isNull(yield* getOwnerTitleLock(threadId));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("skips initial auto-title while locked and generates once cleared", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = ThreadId.make("thread:lock:auto-title");
      const messageId = yield* seedLockedThread(threadId, "Owner pinned title", "Investigate lock");

      yield* runInitialAutoTitle(threadId, "command:lock:initial:1", messageId);
      assert.strictEqual(harness.generateThreadTitle.mock.calls.length, 0);
      const locked = yield* threads.getThreadProjection(threadId);
      assert.strictEqual(locked.thread.title, "Owner pinned title");
      assert.isNotOk(locked.thread.titleRegeneration);

      yield* clearOwnerTitleLock(threadId);
      yield* runInitialAutoTitle(threadId, "command:lock:initial:2", messageId);
      assert.strictEqual(harness.generateThreadTitle.mock.calls.length, 1);
      const unlocked = yield* threads.getThreadProjection(threadId);
      assert.strictEqual(unlocked.thread.title, "Generated title");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses MCP rename and regenerate_title while locked and allows once cleared", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const mcp = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      const threadId = ThreadId.make("thread:lock:mcp");
      yield* seedLockedThread(threadId, "Owner pinned title");
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("env:owner-title-lock"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "owner-title-lock-test",
        thread: undefined,
        client: undefined,
      };

      for (const req of [
        { threadId, action: "rename", title: "Agent hijack" },
        { threadId, action: "regenerate_title" },
      ] as const) {
        const err = yield* Effect.flip(mcp.update(scope, req));
        assert.strictEqual(err.code, "invalid_request");
        assert.include(err.message, "Owner pinned title");
      }
      const stillLocked = yield* threads.getThreadProjection(threadId);
      assert.strictEqual(stillLocked.thread.title, "Owner pinned title");
      assert.isNotOk(stillLocked.thread.titleRegeneration);

      yield* clearOwnerTitleLock(threadId);
      const renamed = yield* mcp.update(scope, {
        threadId,
        action: "rename",
        title: "Agent renamed",
      });
      assert.strictEqual(renamed.title, "Agent renamed");
      const regen = yield* mcp.update(scope, { threadId, action: "regenerate_title" });
      assert.isNotNull(regen.titleRegeneration);
    }).pipe(Effect.provide(harness.layer));
  });
});
