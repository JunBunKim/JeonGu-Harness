import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { makeWorktreeRecovery } from "../jeongu/worktreeRecovery.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  makeCheckpoint,
  makeCheckpointScope,
  makeRollbackAdapter,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const DRIVER = ProviderDriverKind.make("codex");

const makeIsolationStoreLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const projectionLayer = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(databaseLayer),
  );
  const projectLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layerSecureRandom,
    databaseLayer,
    projectionLayer,
    projectLayer,
  );
};

const checkIsolated = (
  thread: { readonly id: ThreadId; readonly worktreePath: string | null },
  scope: { readonly cwd: string },
  taskFolder: {
    readonly repositories: ReadonlyArray<{
      readonly repositoryPath: string;
      readonly worktreePath: string;
      readonly name: string;
    }>;
  } | null = null,
) =>
  Effect.gen(function* () {
    return yield* isCheckpointRestoreIsolated(thread, scope, taskFolder, {
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      projects: yield* ProjectStore.ProjectStoreV2,
    });
  });

const makeSubagentRecord = (
  parentThreadId: ThreadId,
  id: NodeId,
  childThreadId: ThreadId,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id,
  threadId: parentThreadId,
  runId: null,
  parentNodeId: NodeId.make(`parent-node:${id}`),
  origin: "app_owned",
  createdBy: "agent",
  driver: DRIVER,
  providerInstanceId: ProviderInstanceId.make("claude"),
  providerThreadId: null,
  childThreadId,
  nativeTaskRef: { driver: DRIVER, nativeId: "native-task", strength: "strong" },
  prompt: "subagent task",
  title: null,
  model: null,
  status: "completed",
  result: null,
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const subagentUpdatedEvent = (
  eventId: string,
  subagent: OrchestrationV2Subagent,
): Extract<OrchestrationV2DomainEvent, { readonly type: "subagent.updated" }> => ({
  id: EventId.make(eventId),
  type: "subagent.updated",
  threadId: subagent.threadId,
  nodeId: subagent.id,
  driver: subagent.driver,
  providerInstanceId: subagent.providerInstanceId,
  occurredAt: NOW,
  payload: subagent,
});

const initGitRepo = (cwd: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "CheckpointRestoreSafety.test.git", command: "git", cwd, args })
        .pipe(Effect.asVoid, Effect.orDie);
    yield* fs.makeDirectory(cwd, { recursive: true });
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(cwd, relativePath);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
    }
    yield* git("init", "-b", "main");
    yield* git("config", "core.autocrlf", "false");
    yield* git("config", "user.email", "restore-safety@test.local");
    yield* git("config", "user.name", "Restore Safety");
    yield* git("add", ".");
    yield* git("commit", "-m", "initial commit");
    return git;
  });

const makeRealGitRollbackLayer = (options: {
  readonly worktreesDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly onRollbackThread?: () => Effect.Effect<void>;
}) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const serverConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      worktreesDir: options.worktreesDir,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-restore-safety-" })),
    Layer.provide(NodeServices.layer),
  );
  const vcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const vcsLayer = Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(vcsProcessLayer));
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(NodeServices.layer),
  );
  const workflowLayer = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(vcsLayer),
    Layer.provide(gitDriverLayer),
    Layer.provide(NodeServices.layer),
  );
  const checkpointStoreLayer = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(vcsLayer),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const checkpointsLayer = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        checkpointStoreLayer,
        workspaceFoldersTestLayer(),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  const projectMetadataLayer = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const worktreeRestoreLayer = layerThreadWorktreeRestore.pipe(
    Layer.provide(RuntimeLayer.layerProjectService.pipe(Layer.provide(projectMetadataLayer))),
    Layer.provide(
      Layer.mergeAll(
        serverConfigLayer,
        ServerSettings.layerTest(),
        databaseLayer,
        layerNoTaskFolders,
        workflowLayer,
        gitDriverLayer,
        vcsProcessLayer,
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-restore-safety" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({
        instanceId: options.instanceId,
        driver: DRIVER,
        ...(options.onRollbackThread === undefined
          ? {}
          : { onRollbackThread: () => options.onRollbackThread!() }),
      }),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [options.instanceId]: { driver: DRIVER, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(NodeServices.layer));

  return Layer.mergeAll(
    NodeServices.layer,
    vcsProcessLayer,
    projectStoreLayer,
    runtimeLayer,
    checkpointsLayer,
    databaseLayer,
    gitDriverLayer,
    worktreeRestoreLayer,
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          workflowLayer,
          projectStoreLayer,
          runtimeLayer,
          checkpointsLayer,
          worktreeRestoreLayer,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

const seedRealGitRollbackThread = (input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly scopeId: CheckpointScopeId;
  readonly checkpointId: CheckpointId;
  readonly worktreePath: string;
  readonly branch: string | null;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const modelSelection = { instanceId: input.instanceId, model: "test" };
    const nodeId = NodeId.make(`${input.prefix}-node-0`);
    const scope = makeCheckpointScope(input.threadId, input.scopeId, NOW, {
      nodeId,
      providerThreadId: input.providerThreadId,
      cwd: input.worktreePath,
    });
    yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
    const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: input.scopeId,
      ordinalWithinScope: 0,
    });
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:project:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: DateTime.formatIso(NOW),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Restore Project",
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(NOW),
        updatedAt: DateTime.formatIso(NOW),
      },
    });
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          `seed:${input.prefix}:thread`,
          makeThread(input.threadId, NOW, {
            projectId: input.projectId,
            providerInstanceId: input.instanceId,
            modelSelection,
            worktreePath: input.worktreePath,
            branch: input.branch,
            activeProviderThreadId: input.providerThreadId,
          }),
        ),
        providerThreadUpdatedEvent(
          `seed:${input.prefix}:provider-thread`,
          makeProviderThread(input.threadId, input.providerThreadId, NOW, {
            driver: DRIVER,
            providerInstanceId: input.instanceId,
            providerSessionId: input.providerSessionId,
            nativeThreadRef: {
              driver: DRIVER,
              nativeId: `${input.prefix}-native-thread`,
              strength: "strong",
            },
          }),
        ),
        checkpointScopeCreatedEvent(`seed:${input.prefix}:scope`, scope),
        checkpointCapturedEvent(
          `seed:${input.prefix}:checkpoint`,
          makeCheckpoint(input.threadId, input.scopeId, 0, NOW, {
            id: input.checkpointId,
            nodeId,
            ref: baselineRef,
          }),
        ),
        runEvent(
          `seed:${input.prefix}:run`,
          "run.created",
          makeRun(input.threadId, RunId.make("later-run"), NOW, {
            ordinal: 1,
            providerInstanceId: input.instanceId,
            modelSelection,
            providerThreadId: input.providerThreadId,
          }),
        ),
      ],
    });
  });

it.effect.each([
  "nested",
  "ancestor",
  "provider",
  "sibling",
  "shared-provider",
  "conversation",
] as const)("preserves overlapping workspace files, owner=%s", (owner) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-" }),
    );
    const repoDir = path.join(parent, "repo");
    const worktreesDir = path.join(parent, "worktrees");
    const cwd = path.join(worktreesDir, "worktree");
    const nested = path.join(cwd, "nested");
    const sibling = path.join(worktreesDir, "worktree2");
    const otherFile = path.join(nested, "other-thread.txt");
    const threadId = ThreadId.make("restore-current");
    const otherId = ThreadId.make("restore-other");
    const projectId = ProjectId.make("restore-project");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const otherProviderThreadId = ProviderThreadId.make("restore-other-provider");
    const otherProviderSessionId = ProviderSessionId.make("restore-other-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    let providerRollbackCalls = 0;
    const otherWorktreePath =
      owner === "ancestor" || owner === "conversation"
        ? worktreesDir
        : owner === "nested"
          ? nested
          : sibling;
    const layerTest = makeRealGitRollbackLayer({
      worktreesDir,
      instanceId,
      // Provider rollback must run before filesystem restore removes the uncommitted marker.
      onRollbackThread: () =>
        Effect.gen(function* () {
          providerRollbackCalls += 1;
          assert.equal(
            yield* fs.readFileString(otherFile).pipe(Effect.orDie),
            "other thread's uncommitted work",
          );
        }),
    });
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);

    yield* Effect.gen(function* () {
      const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* git("worktree", "add", "-b", "feature", cwd);
      yield* fs.makeDirectory(sibling, { recursive: true });

      yield* seedRealGitRollbackThread({
        prefix: "current",
        threadId,
        projectId,
        workspaceRoot: repoDir,
        instanceId,
        providerThreadId,
        providerSessionId,
        scopeId,
        checkpointId,
        worktreePath: cwd,
        branch: "feature",
      });

      // Write the overlapping uncommitted file after the baseline checkpoint was captured.
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.writeFileString(otherFile, "other thread's uncommitted work");

      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "seed:other:thread",
            makeThread(otherId, NOW, {
              projectId,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              worktreePath: otherWorktreePath,
              ...(owner === "provider" || owner === "shared-provider"
                ? { activeProviderThreadId: otherProviderThreadId }
                : {}),
            }),
          ),
          ...(owner === "provider" || owner === "shared-provider"
            ? ([
                {
                  id: EventId.make("seed:other:provider-session"),
                  type: "provider-session.attached",
                  threadId: otherId,
                  occurredAt: NOW,
                  payload: makeProviderSession(otherProviderSessionId, NOW, {
                    driver: DRIVER,
                    providerInstanceId: instanceId,
                    status: "running",
                    cwd: owner === "shared-provider" ? cwd : nested,
                    model: "test",
                    capabilities: {
                      ...CodexProviderCapabilities,
                      sessions: {
                        ...CodexProviderCapabilities.sessions,
                        supportsMultipleProviderThreadsPerSession: owner === "shared-provider",
                      },
                    },
                  }),
                },
                providerThreadUpdatedEvent(
                  "seed:other:provider-thread",
                  makeProviderThread(otherId, otherProviderThreadId, NOW, {
                    driver: DRIVER,
                    providerInstanceId: instanceId,
                    providerSessionId: otherProviderSessionId,
                    nativeThreadRef: {
                      driver: DRIVER,
                      nativeId: "restore-other-native-thread",
                      strength: "strong",
                    },
                  }),
                ),
              ] as const)
            : []),
        ],
      });

      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      if (rejected) {
        const error = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
          .pipe(Effect.flip);
        assert.equal(error.reason, "shared-workspace");
        assert.equal(CheckpointRollbackService.rollbackFailureClientMessage(error), error.message);
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
      } else {
        yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
        assert.equal(providerRollbackCalls, 1);
        assert.equal(yield* fs.exists(otherFile), !restoreFiles);
      }
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "ends work an earlier rewind kept", kept: true, rollbacks: 1 },
  { name: "leaves work no rewind kept running", kept: false, rollbacks: 0 },
])("restoring files with no run to discard $name", ({ kept, rollbacks }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-kept-" }),
    );
    const repoDir = path.join(parent, "repo");
    const worktreesDir = path.join(parent, "worktrees");
    const worktreePath = path.join(worktreesDir, "worktree");
    const readme = path.join(worktreePath, "README.md");
    const threadId = ThreadId.make("restore-kept");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    let providerRollbackCalls = 0;

    yield* Effect.gen(function* () {
      const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* git("worktree", "add", "-b", "feature", worktreePath);
      yield* seedRealGitRollbackThread({
        prefix: "kept",
        threadId,
        projectId: ProjectId.make("restore-project"),
        workspaceRoot: repoDir,
        instanceId,
        providerThreadId,
        providerSessionId,
        scopeId,
        checkpointId,
        worktreePath,
        branch: "feature",
      });
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          runEvent(
            "seed:kept:run-discarded",
            "run.updated",
            makeRun(threadId, RunId.make("later-run"), NOW, {
              ordinal: 1,
              status: "rolled_back",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              providerThreadId,
            }),
          ),
          providerThreadUpdatedEvent(
            "seed:kept:provider-thread-working",
            makeProviderThread(threadId, providerThreadId, NOW, {
              driver: DRIVER,
              providerInstanceId: instanceId,
              providerSessionId,
              nativeThreadRef: {
                driver: DRIVER,
                nativeId: "kept-native-thread",
                strength: "strong",
              },
              pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
              ...(kept ? { rollbackKeptBackgroundWork: true } : {}),
            }),
          ),
        ],
      });
      yield* fs.writeFileString(readme, "dirty\n");

      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      yield* service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
      });
      assert.equal(providerRollbackCalls, rollbacks);
      assert.equal(yield* fs.readFileString(readme), "start\n");
    }).pipe(
      Effect.provide(
        makeRealGitRollbackLayer({
          worktreesDir,
          instanceId,
          onRollbackThread: () =>
            Effect.sync(() => {
              providerRollbackCalls += 1;
            }),
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets rollback recreate a worktree storage cleanup removed", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-removed-" });
    const worktreePath = path.join(parent, "worktree");
    const isolated = yield* checkIsolated(
      { id: ThreadId.make("restore-removed"), worktreePath },
      { cwd: worktreePath },
    );
    assert.isTrue(isolated);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("counts a task folder's repository worktrees as part of what a restore changes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-task-folder-" }),
    );
    // The worktrees directory is reached through a symlink; the other thread holds the real path.
    const real = path.join(parent, "real", "task");
    const named = path.join(parent, "linked", "task");
    yield* fileSystem.makeDirectory(path.join(real, "shop"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(real, "web"));
    yield* fileSystem.symlink(path.join(parent, "real"), path.join(parent, "linked"));
    const worktreePath = path.join(named, "shop");
    const otherId = ThreadId.make("restore-task-folder-other");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:task-folder:other",
        makeThread(otherId, NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath: path.join(real, "web"),
        }),
      ),
    );
    const isolated = (repositories: ReadonlyArray<string>) =>
      checkIsolated(
        { id: ThreadId.make("restore-task-folder"), worktreePath },
        { cwd: path.join(real, "shop") },
        {
          repositories: repositories.map((folder) => ({
            repositoryPath: "/tracked/web",
            worktreePath: folder,
            name: "web",
          })),
        },
      );

    assert.isTrue(yield* isolated([]));
    assert.isFalse(yield* isolated([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("counts another thread's checkpoint scope folders as shared", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-scope-cwd-" }),
    );
    const restored = path.join(parent, "restored");
    const otherWorktree = path.join(parent, "other");
    yield* fileSystem.makeDirectory(restored);
    yield* fileSystem.makeDirectory(otherWorktree);
    const otherId = ThreadId.make("restore-scope-cwd-other");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:scope-cwd:other",
        makeThread(otherId, NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath: otherWorktree,
          // Archived threads keep their checkouts, so their folders still count.
          archivedAt: NOW,
        }),
      ),
    );
    const check = checkIsolated(
      { id: ThreadId.make("restore-scope-cwd"), worktreePath: restored },
      { cwd: restored },
    );

    assert.isTrue(yield* check);
    yield* projections.apply(
      checkpointScopeCreatedEvent(
        "seed:scope-cwd:other:scope",
        makeCheckpointScope(otherId, CheckpointScopeId.make("restore-scope-cwd-other"), NOW, {
          cwd: restored,
        }),
      ),
    );
    assert.isFalse(yield* check);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("builds full thread shells only for threads in the restored worktree", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-shells-" }),
    );
    const worktreePath = path.join(parent, "restored");
    yield* fileSystem.makeDirectory(worktreePath);
    const parentId = ThreadId.make("restore-shells-parent");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:shells:side-chat",
        makeThread(ThreadId.make("restore-shells-side-chat"), NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath,
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "fork",
            rootThreadId: parentId,
            sideChat: true,
          },
        }),
      ),
    );
    for (const [index, archived] of [false, false, true].entries()) {
      yield* projections.apply(
        threadCreatedEvent(
          `seed:shells:other:${index}`,
          makeThread(ThreadId.make(`restore-shells-other-${index}`), NOW, {
            projectId: ProjectId.make("restore-project"),
            worktreePath: path.join(parent, `other-${index}`),
            archivedAt: archived ? NOW : null,
          }),
        ),
      );
    }
    let shellsBuilt = 0;
    const isolated = yield* isCheckpointRestoreIsolated(
      { id: parentId, worktreePath },
      { cwd: worktreePath },
      null,
      {
        fileSystem,
        path,
        projects: yield* ProjectStore.ProjectStoreV2,
        projections: {
          ...projections,
          getShellSnapshot: (options) =>
            projections.getShellSnapshot(options).pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() => {
                  shellsBuilt += snapshot.threads.length + snapshot.archivedThreads.length;
                }),
              ),
            ),
          getRestoreIsolationThreads: (threadId, peerPath) =>
            projections.getRestoreIsolationThreads(threadId, peerPath).pipe(
              Effect.tap(({ peers }) =>
                Effect.sync(() => {
                  shellsBuilt += peers.length;
                }),
              ),
            ),
        },
      },
    );
    assert.isTrue(isolated);
    assert.equal(shellsBuilt, 1, "full shells built for threads outside the restored worktree");
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect.each([
  { sideChat: "answering questions", running: false, toolItems: 0, isolated: true },
  { sideChat: "running", running: true, toolItems: 0, isolated: false },
  { sideChat: "after running tools", running: false, toolItems: 1, isolated: false },
] as const)(
  "a side chat $sideChat shares the parent's worktree: $isolated",
  ({ running, toolItems, isolated }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-v2-restore-side-chat-",
      });
      const parentId = ThreadId.make("restore-side-chat-parent");
      const sideChatId = ThreadId.make("restore-side-chat");
      yield* projections.apply(
        threadCreatedEvent(
          "seed:side-chat:thread",
          makeThread(sideChatId, NOW, {
            projectId: ProjectId.make("restore-project"),
            worktreePath,
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: parentId,
              sideChat: true,
            },
          }),
        ),
      );
      if (running) {
        yield* projections.apply(
          runEvent(
            "seed:side-chat:run",
            "run.created",
            makeRun(sideChatId, RunId.make("side-chat-run"), NOW, { status: "running" }),
          ),
        );
      }
      for (let index = 0; index < toolItems; index++) {
        yield* projections.apply(
          turnItemUpdatedEvent(`seed:side-chat:tool:${index}`, {
            id: TurnItemId.make(`side-chat-tool-${index}`),
            type: "command_execution",
            threadId: sideChatId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed",
            title: null,
            input: "ls",
            startedAt: NOW,
            completedAt: NOW,
            updatedAt: NOW,
          }),
        );
      }
      const result = yield* checkIsolated({ id: parentId, worktreePath }, { cwd: worktreePath });
      assert.equal(result, isolated);
    }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "completed native child", isolated: true },
  { name: "interrupted native child", isolated: true },
  { name: "interrupted child with running file change", isolated: false },
  { name: "native child with provider background task", isolated: false },
  { name: "native child with parent background task", isolated: false },
  { name: "native child with another provider parent task", isolated: true },
  { name: "missing task record", isolated: false },
  { name: "completed child with pending task", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "completed grandchild", isolated: true },
  { name: "unrelated child", isolated: false },
  { name: "running child", isolated: false },
  { name: "held queue", isolated: false },
  { name: "failed child", isolated: false },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-child-" });
    const projectId = ProjectId.make("restore-project");
    const parentId = ThreadId.make("restore-parent");
    const childId = ThreadId.make("restore-child");
    const ancestorId = ThreadId.make("restore-ancestor");
    const childTaskNodeId = NodeId.make("child-task");
    const ancestorTaskNodeId = NodeId.make("ancestor-task");
    const isNative = name.includes("native child");
    const hasAncestor = name === "completed grandchild" || name === "grandchild through fork";
    const childParentId = hasAncestor
      ? ancestorId
      : name === "unrelated child"
        ? ThreadId.make("another-parent")
        : parentId;

    yield* projections.apply(
      threadCreatedEvent("seed:parent", makeThread(parentId, NOW, { projectId, worktreePath })),
    );
    if (hasAncestor) {
      yield* projections.apply(
        threadCreatedEvent(
          "seed:ancestor",
          makeThread(ancestorId, NOW, {
            projectId,
            worktreePath,
            creationSource: "mcp",
            forkedFrom: { type: "node", nodeId: ancestorTaskNodeId },
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
              rootThreadId: parentId,
            },
          }),
        ),
      );
      yield* projections.apply(
        runEvent(
          "seed:ancestor:run",
          "run.created",
          makeRun(ancestorId, RunId.make("ancestor-run"), NOW, { status: "completed" }),
        ),
      );
      yield* projections.apply(
        subagentUpdatedEvent(
          "seed:parent:ancestor-task",
          makeSubagentRecord(parentId, ancestorTaskNodeId, ancestorId),
        ),
      );
    }

    yield* projections.apply(
      threadCreatedEvent(
        "seed:child",
        makeThread(childId, NOW, {
          projectId,
          worktreePath,
          creationSource: isNative ? "provider" : "mcp",
          forkedFrom: { type: "node", nodeId: childTaskNodeId },
          lineage: {
            parentThreadId: childParentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
        }),
      ),
    );
    if (!isNative) {
      const childRunStatus =
        name === "running child"
          ? "running"
          : name === "failed child"
            ? "failed"
            : name === "interrupted child with running file change"
              ? "interrupted"
              : "completed";
      yield* projections.apply(
        runEvent(
          "seed:child:run",
          "run.created",
          makeRun(childId, RunId.make("child-run"), NOW, { status: childRunStatus }),
        ),
      );
      if (name === "held queue") {
        yield* projections.apply(
          runEvent(
            "seed:child:queued-run",
            "run.created",
            makeRun(childId, RunId.make("child-run-queued"), NOW, {
              ordinal: 2,
              status: "queued",
            }),
          ),
        );
      }
    }
    if (name !== "missing task record") {
      yield* projections.apply(
        subagentUpdatedEvent(
          "seed:child:task",
          makeSubagentRecord(childParentId, childTaskNodeId, childId, {
            origin: isNative ? "provider_native" : "app_owned",
            status:
              name === "completed child with pending task"
                ? "running"
                : name.startsWith("interrupted")
                  ? "interrupted"
                  : "completed",
          }),
        ),
      );
    }
    if (name === "interrupted child with running file change") {
      yield* projections.apply(
        turnItemUpdatedEvent("seed:child:file-change", {
          id: TurnItemId.make("child-file-change"),
          type: "file_change",
          threadId: childId,
          runId: RunId.make("child-run"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          fileName: TrimmedNonEmptyString.make("src/app.ts"),
          startedAt: NOW,
          completedAt: null,
          updatedAt: NOW,
        }),
      );
    }
    if (name === "native child with provider background task") {
      yield* projections.apply(
        providerThreadUpdatedEvent(
          "seed:child:provider-thread",
          makeProviderThread(childId, ProviderThreadId.make("child-provider-thread"), NOW, {
            providerInstanceId: ProviderInstanceId.make("claude"),
            pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
          }),
        ),
      );
    }
    if (
      name === "native child with parent background task" ||
      name === "native child with another provider parent task"
    ) {
      yield* projections.apply(
        providerThreadUpdatedEvent(
          "seed:parent:provider-thread",
          makeProviderThread(parentId, ProviderThreadId.make("parent-provider-thread"), NOW, {
            providerInstanceId: ProviderInstanceId.make(
              name === "native child with another provider parent task"
                ? "other-provider"
                : "claude",
            ),
            pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
          }),
        ),
      );
    }

    const result = yield* checkIsolated({ id: parentId, worktreePath }, { cwd: worktreePath });
    assert.equal(result, isolated);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect(
  "keeps ignored files when a file rewind recreates a worktree that lost its checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
      );
      const repoDir = path.join(parent, "repo");
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      const threadId = ThreadId.make("restore-leftover");
      const projectId = ProjectId.make("restore-project");
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const providerSessionId = ProviderSessionId.make("restore-session");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const layerTest = makeRealGitRollbackLayer({ worktreesDir, instanceId });

      yield* Effect.gen(function* () {
        const git = yield* initGitRepo(repoDir, {
          ".gitignore": ".env.local\n",
          "README.md": "start\n",
        });
        yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
        yield* git("worktree", "add", "-b", "feature", worktreePath);

        // Give the captured checkpoint content distinct from the branch tip to prove restore ran.
        yield* fs.writeFileString(path.join(worktreePath, "README.md"), "checkpoint\n");
        yield* seedRealGitRollbackThread({
          prefix: "leftover",
          threadId,
          projectId,
          workspaceRoot: repoDir,
          instanceId,
          providerThreadId,
          providerSessionId,
          scopeId,
          checkpointId,
          worktreePath,
          branch: "feature",
        });

        // The removal that stopped partway took `.git`; the ignored file is still there.
        yield* fs.writeFileString(path.join(worktreePath, "README.md"), "dirty\n");
        yield* fs.remove(path.join(worktreePath, ".git"), { recursive: true, force: true });
        yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "SECRET=1\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        yield* service.execute({
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
          restoreFiles: true,
        });
        assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
        assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "README.md")),
          "checkpoint\n",
        );
      }).pipe(Effect.provide(layerTest));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A thread rewound after storage cleanup removed its worktree and saved the commit it was on. */
const withCleanedThread = <E, R>(
  prefix: string,
  test: (fixture: Effect.Success<ReturnType<typeof cleanedThread>>) => Effect.Effect<void, E, R>,
  providerInstanceId = ProviderInstanceId.make("restore-instance"),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: `t3-v2-${prefix}-` }),
    );
    const state = { providerRollbacks: 0 };
    yield* cleanedThread(parent, state).pipe(
      Effect.flatMap(test),
      Effect.provide(
        makeRealGitRollbackLayer({
          worktreesDir: (yield* Path.Path).join(parent, "worktrees"),
          instanceId: providerInstanceId,
          onRollbackThread: () => Effect.sync(() => void state.providerRollbacks++),
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const cleanedThread = Effect.fnUntraced(function* (
  parent: string,
  state: { readonly providerRollbacks: number },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const recovery = yield* makeWorktreeRecovery;
  const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const repoDir = path.join(parent, "repo");
  const worktreePath = path.join(parent, "worktrees", "repo", "feature");
  const threadId = ThreadId.make("restore-cleaned");
  const projectId = ProjectId.make("restore-project");
  const target = {
    threadId,
    providerThreadId: ProviderThreadId.make("restore-provider"),
    checkpointId: CheckpointId.make("restore-checkpoint"),
    scopeId: CheckpointScopeId.make("restore-scope"),
  };
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "CheckpointRestoreSafety.test.git", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* initGitRepo(repoDir, { "README.md": "start\n" });
  const clean = Effect.fnUntraced(function* (
    id: ThreadId,
    branch: string,
    folder: string,
    beforeCleanup: Effect.Effect<void>,
  ) {
    yield* git(repoDir, "worktree", "add", "-b", branch, folder);
    yield* fs.writeFileString(path.join(folder, "thread.txt"), `${branch} work\n`);
    yield* git(folder, "add", ".");
    yield* git(folder, "commit", "-m", branch);
    yield* beforeCleanup;
    const commit = yield* git(folder, "rev-parse", "HEAD");
    const saved = { threadId: id, projectId, repository: repoDir, worktreePath: folder, branch };
    yield* recovery
      .protect({ ...saved, commit })
      .pipe(Effect.andThen(git(repoDir, "worktree", "remove", "--force", folder)), Effect.scoped);
    return commit;
  });
  const seed = seedRealGitRollbackThread({
    ...target,
    prefix: "cleaned",
    projectId,
    workspaceRoot: repoDir,
    instanceId: ProviderInstanceId.make("restore-instance"),
    providerSessionId: ProviderSessionId.make("restore-session"),
    worktreePath,
    branch: "feature",
  });
  const seedContext = yield* Effect.context<Effect.Services<typeof seed>>();
  const commit = yield* clean(
    threadId,
    "feature",
    worktreePath,
    // Give the checkpoint content distinct from the saved commit to prove the restore ran.
    fs
      .writeFileString(path.join(worktreePath, "README.md"), "checkpoint\n")
      .pipe(Effect.andThen(seed), Effect.provide(seedContext), Effect.orDie),
  );
  return {
    fs,
    path,
    sql,
    repoDir,
    worktreePath,
    commit,
    state,
    git,
    clean,
    rollback: (restoreFiles: boolean) => service.execute({ ...target, restoreFiles }),
    pendingSetup: (yield* ThreadWorktreeRestore)
      .pendingSetup({ projectId, worktreePath })
      .pipe(Effect.map((pending) => pending?.worktreePath)),
    saved: Effect.all({
      records: sql<{ thread_id: string }>`SELECT * FROM jeongu_worktree_recoveries`,
      refs: git(repoDir, "for-each-ref", "refs/heads/", "refs/t3/worktree-recovery/"),
    }),
  };
});

it.effect.each([true, false])(
  "rewinds a cleaned thread on its saved commit after the branch is lost, restoreFiles=%s",
  (restoreFiles) =>
    withCleanedThread("cleaned", (fixture) =>
      Effect.gen(function* () {
        const { fs, path, repoDir, worktreePath, commit, state, git, clean, saved } = fixture;
        const sibling = ThreadId.make("restore-sibling");
        const siblingPath = path.join(path.dirname(worktreePath), "sibling");
        const siblingCommit = yield* clean(sibling, "sibling", siblingPath, Effect.void);
        yield* git(repoDir, "branch", "-D", "feature");
        // A repository hook that refuses the recovery ref must not leave it behind.
        const hook = path.join(repoDir, ".git", "hooks", "reference-transaction");
        yield* fs.makeDirectory(path.dirname(hook), { recursive: true });
        yield* fs.writeFileString(hook, "#!/bin/sh\n! grep -q refs/t3/worktree-recovery/\n");
        yield* fs.chmod(hook, 0o755);

        yield* fixture.rollback(restoreFiles);

        assert.equal(yield* git(worktreePath, "branch", "--show-current"), "feature");
        assert.equal(yield* git(worktreePath, "rev-parse", "HEAD"), commit);
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "README.md")),
          restoreFiles ? "checkpoint\n" : "start\n",
        );
        assert.equal(state.providerRollbacks, 1);
        assert.equal(yield* fixture.pendingSetup, worktreePath);
        const { records, refs } = yield* saved;
        assert.deepEqual(
          records.map((record) => record.thread_id),
          [sibling],
        );
        const kept = refs.split("\n").filter((ref) => ref.includes("refs/t3/"));
        assert.lengthOf(kept, 1);
        assert.include(kept[0], siblingCommit);
        assert.isFalse(yield* fs.exists(siblingPath));
      }),
    ),
);

it.effect.each([
  ["its branch moved on to changed code", false, "moved after this thread's worktree"],
  ["another checkout is at its path", true, "Another folder or checkout is using"],
  ["its record is lost", true, "do not confirm which commit it was on"],
  ["a rewind without files finds a leftover folder", false, "Another folder or checkout is using"],
] as const)(
  "refuses to rewind a cleaned thread when %s, until that is resolved",
  ([conflict, restoreFiles, message]) =>
    withCleanedThread("conflict", (fixture) =>
      Effect.gen(function* () {
        const { fs, path, sql, repoDir, worktreePath, commit, state, git, saved } = fixture;
        const moved = path.join(path.dirname(worktreePath), "moved");
        let files = ["README.md", "thread.txt"];
        let resolve: Effect.Effect<unknown>;
        if (conflict === "its branch moved on to changed code") {
          yield* git(repoDir, "worktree", "add", moved, "feature");
          yield* fs.writeFileString(path.join(moved, "thread.txt"), "newer work\n");
          yield* git(moved, "commit", "-am", "newer");
          yield* git(moved, "switch", "--detach");
          resolve = Effect.orDie(git(repoDir, "branch", "-m", "feature", "newer"));
        } else if (conflict === "another checkout is at its path") {
          yield* git(repoDir, "worktree", "add", "-b", "other", worktreePath, commit);
          yield* fs.writeFileString(path.join(worktreePath, "notes.md"), "keep me");
          files = [...files, "notes.md"];
          resolve = Effect.orDie(git(repoDir, "worktree", "move", worktreePath, moved));
        } else if (conflict === "its record is lost") {
          yield* sql`CREATE TABLE backup AS SELECT * FROM jeongu_worktree_recoveries`;
          yield* sql`DELETE FROM jeongu_worktree_recoveries`;
          resolve = Effect.orDie(sql`INSERT INTO jeongu_worktree_recoveries SELECT * FROM backup`);
        } else {
          files = ["node_modules"];
          yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
          resolve = Effect.orDie(fs.rename(worktreePath, moved));
        }
        const folder = fs
          .readDirectory(worktreePath)
          .pipe(Effect.orElseSucceed((): Array<string> => []));
        const before = { saved: yield* saved, folder: yield* folder };

        const error = yield* Effect.flip(fixture.rollback(restoreFiles));

        assert.include(CheckpointRollbackService.rollbackFailureClientMessage(error), message);
        assert.equal(state.providerRollbacks, 0);
        assert.deepEqual({ saved: yield* saved, folder: yield* folder }, before);
        assert.isUndefined(yield* fixture.pendingSetup);

        yield* resolve;
        yield* fixture.rollback(restoreFiles);
        assert.equal(state.providerRollbacks, 1);
        assert.equal(yield* git(worktreePath, "branch", "--show-current"), "feature");
        assert.equal(yield* git(worktreePath, "rev-parse", "HEAD"), commit);
        assert.deepEqual((yield* saved).records, []);
        if (conflict !== "its record is lost") {
          const left = (yield* fs.readDirectory(moved)).filter((name) => name !== ".git");
          assert.deepEqual(left.toSorted(), files.toSorted());
        }
      }),
    ),
);

it.effect.each([
  ["its provider cannot open", "unexpected-failure"],
  ["another thread works inside its folder", "shared-workspace"],
] as const)("keeps a cleaned thread's saved commit when %s", ([blocker, reason]) =>
  withCleanedThread(
    "blocked",
    (fixture) =>
      Effect.gen(function* () {
        if (reason === "shared-workspace") {
          const worktreePath = fixture.path.join(fixture.worktreePath, "nested");
          const other = makeThread(ThreadId.make("restore-other"), NOW, { worktreePath });
          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({ events: [threadCreatedEvent("seed:other:thread", other)] });
        }
        const before = yield* fixture.saved;
        const error = yield* Effect.flip(fixture.rollback(true));
        assert.equal(error.reason, reason);
        assert.isFalse(yield* fixture.fs.exists(fixture.worktreePath));
        assert.deepEqual(yield* fixture.saved, before);
        assert.isUndefined(yield* fixture.pendingSetup);
      }),
    blocker === "its provider cannot open"
      ? ProviderInstanceId.make("another-instance")
      : undefined,
  ),
);

it.effect.each([
  { mode: "missing-ref", restoreFiles: true },
  { mode: "index-lock", restoreFiles: true },
  { mode: "conversation-only", restoreFiles: false },
] as const)(
  "validates restore preconditions before provider rollback, mode=$mode",
  ({ mode, restoreFiles }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: `t3-v2-restore-${mode}-` }),
      );
      const repoDir = path.join(parent, "repo");
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "worktree");
      const readme = path.join(worktreePath, "README.md");
      const threadId = ThreadId.make(`restore-${mode}`);
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      let providerRollbackCalls = 0;

      yield* Effect.gen(function* () {
        const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        yield* git("worktree", "add", "-b", "feature", worktreePath);
        yield* seedRealGitRollbackThread({
          prefix: mode,
          threadId,
          projectId: ProjectId.make("restore-project"),
          workspaceRoot: repoDir,
          instanceId,
          providerThreadId,
          providerSessionId: ProviderSessionId.make("restore-session"),
          scopeId,
          checkpointId,
          worktreePath,
          branch: "feature",
        });

        const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId,
          ordinalWithinScope: 0,
        });
        if (mode === "missing-ref" || mode === "conversation-only") {
          yield* git("update-ref", "-d", baselineRef);
        }
        let indexLockPath: string | undefined;
        if (mode === "index-lock" || mode === "conversation-only") {
          indexLockPath = path.join(repoDir, ".git", "worktrees", "worktree", "index.lock");
          yield* fs.writeFileString(indexLockPath, "locked");
        }
        yield* fs.writeFileString(readme, "dirty\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const input = { threadId, providerThreadId, checkpointId, scopeId, restoreFiles };
        if (!restoreFiles) {
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "dirty\n");
          return;
        }

        const error = yield* service.execute(input).pipe(Effect.flip);
        assert.equal(error.reason, "unexpected-failure");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(error),
          mode === "index-lock"
            ? VcsProcess.GIT_INDEX_LOCKED_DETAIL
            : CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
        );
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fs.readFileString(readme), "dirty\n");

        if (indexLockPath !== undefined) {
          yield* fs.remove(indexLockPath, { force: true });
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "start\n");
        }
      }).pipe(
        Effect.provide(
          makeRealGitRollbackLayer({
            worktreesDir,
            instanceId,
            onRollbackThread: () =>
              Effect.sync(() => {
                providerRollbackCalls += 1;
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
