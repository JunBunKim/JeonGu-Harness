// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a junction.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { WorkflowRolePolicyStore } from "../jeongu/workflowRolePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UntrustedRepoPath } from "../security/untrustedPath.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        driver: ProviderDriverKind.make(instanceId),
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = (onLookup?: () => void) =>
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread(input) {
        onLookup?.();
        return Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace);
      },
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "/project-root",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
  workspaceRoot = "/project-root",
) {
  const database = SqlitePersistence.layerMemory;
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:runtime-policy:project"),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [...trackedFolders],
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
      return projects;
    }),
  ).pipe(Layer.provide(store), Layer.provideMerge(database), Layer.orDie);
}

const layerConfig = (untrustedRepoPath: UntrustedRepoPath | null = null) =>
  ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }, { untrustedRepoPath }).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
    readonly untrustedRepoPath?: UntrustedRepoPath;
    readonly config?: ServerConfig.ServerConfig["Service"];
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      seededProjectStoreLayer(
        options?.trackedFolders,
        options?.config?.untrustedRepoPath ?? undefined,
      ),
    ),
    Layer.provide(
      options?.config === undefined
        ? layerConfig(options?.untrustedRepoPath)
        : ServerConfig.layer(options.config),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(layerConfig()),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.effect("resolves the checkpoint root without walking the workspace until turn start", () => {
  let lookups = 0;
  const workspaceFolders = layerWorkspaceFoldersTest(() => {
    lookups++;
  });
  return Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
    assert.equal(lookups, 0);
    assert.equal(checkpoint.cwd, "/project-root");
    assert.isUndefined(checkpoint.workspace);
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.equal(lookups, 1);
    assert.equal(turn.cwd, checkpoint.cwd);
    assert.deepEqual(turn.workspace, trackedWorkspace);
  }).pipe(Effect.provide(layerWithPolicy(undefined, { workspaceFolders })));
});

it.effect(
  "hands a turn its checkout's forge variables, kept secret until an adapter reads them",
  () => {
    const checkouts: Array<string> = [];
    const agentEnvironment = Layer.succeed(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
        forCheckout: (cwd) =>
          Effect.sync(() => {
            checkouts.push(cwd);
            return { GH_TOKEN: Redacted.make("work-token") };
          }),
      }),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
      assert.isUndefined(checkpoint.environment);
      const turn = yield* policy.resolve({ thread, modelSelection });
      assert.deepEqual(checkouts, ["/project-root"]);
      assert.notInclude(JSON.stringify(turn), "work-token");
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), { GH_TOKEN: "work-token" });
    }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment })));
  },
);

it.effect("never picks a forge account for an untrusted repository's own remote", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    assert.isUndefined((yield* policy.resolve({ thread, modelSelection })).environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        untrustedRepoPath: UntrustedRepoPath.make("/project-root"),
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: () => Effect.succeed({ GH_TOKEN: Redacted.make("work-token") }),
          }),
        ),
      }),
    ),
  ),
);

it.effect("refuses a turn outside an untrusted server's repository and worktrees", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "policy-cwd-" }));
    const repo = path.join(base, "repo");
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(
        ServerConfig.layerTest(base, base, { untrustedRepoPath: UntrustedRepoPath.make(repo) }),
      ),
    );
    const managed = path.join(config.worktreesDir, "repo", "branch");
    const empty = path.join(config.worktreesDir, "empty");
    const outside = path.join(base, "outside");
    const linked = path.join(config.worktreesDir, "linked");
    for (const folder of [repo, empty, outside]) yield* fs.makeDirectory(folder);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const identity = ["-c", "user.name=a", "-c", "user.email=a@example.test"];
    for (const args of [
      ["init", "--quiet"],
      [...identity, "commit", "--quiet", "--allow-empty", "-m", "initial"],
      ["worktree", "add", "--quiet", managed],
    ]) {
      assert.equal(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd: repo })), 0);
    }
    yield* Effect.promise(() => NodeFSP.symlink(outside, linked, "junction"));
    yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (worktreePath: string | null) =>
        policy.resolve({ thread: makeThread({ now, worktreePath }), modelSelection });
      assert.equal((yield* resolve(null)).cwd, repo);
      assert.equal((yield* resolve(managed)).cwd, managed);
      for (const cwd of [
        outside,
        linked,
        empty,
        config.worktreesDir,
        path.join(managed, "missing"),
      ]) {
        assert.equal((yield* Effect.flip(resolve(cwd)))._tag, "RuntimePolicyResolveError", cwd);
      }
    }).pipe(Effect.provide(layerWithPolicy(undefined, { config })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("leaves a provider instance's own GitHub token in charge of its agents", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.isUndefined(turn.environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: Effect.fn("test.forCheckout")(function* () {
              return yield* Effect.succeed({ GH_TOKEN: Redacted.make("work-token") });
            }),
          }),
        ),
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: "codex",
              environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
            },
          },
        },
      }),
    ),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.layer(
  layerTest.pipe(
    Layer.provideMerge(WorkflowRolePolicyStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
)("RuntimePolicyV2 for chats with saved limits", (it) => {
  it.effect("holds a reopened chat to the limits its row was saved with", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      // Rows as earlier versions wrote them, some for bot chats that nothing starts any more.
      const saved = (name: string, row: string) =>
        Effect.gen(function* () {
          const id = ThreadId.make(`thread:${name}`);
          yield* sql`INSERT INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES (${id}, ${row}, '2026-12-24T00:00:00.000Z')`;
          const thread = { ...makeThread({ now, worktreePath: null }), id };
          return (instance: string) =>
            policy.resolve({
              thread,
              modelSelection: { instanceId: ProviderInstanceId.make(instance), model: "any" },
            });
        });
      const setupRow = (agreed: boolean) =>
        `{"readOnly":true,"allowWorkflowControl":false,"setupConsultation":{"projectId":"p","canonicalRoot":"/project-root","allowAdvisoryReadOnly":${agreed}}}`;
      const readOnly = { readOnly: true, allowWorkflowControl: false };

      const reviewer = yield* saved(
        "reviewer",
        '{"readOnly":true,"allowDelegation":false,"allowWorkflowControl":false,"disableAutoMemory":true}',
      );
      for (const instance of ["claudeAgent", "codex"]) {
        const { rolePolicy, interactionMode, disableAutoMemory } = yield* reviewer(instance);
        assert.deepEqual(rolePolicy, { ...readOnly, allowDelegation: false, disableAutoMemory });
        assert.deepEqual([interactionMode, disableAutoMemory], ["plan", true]);
      }

      const writer = yield* saved(
        "writer",
        '{"writeRoots":[".jeongu/bot-staging/r1"],"disallowedTools":["Bash","PowerShell"],"allowWorkflowControl":false}',
      );
      assert.deepEqual((yield* writer("claudeAgent")).rolePolicy, {
        writeRoots: [".jeongu/bot-staging/r1"],
        disallowedTools: ["Bash", "PowerShell"],
        allowWorkflowControl: false,
      });
      assert.equal((yield* Effect.flip(writer("codex")))._tag, "RuntimePolicyResolveError");

      const setup = yield* saved("setup", setupRow(false));
      for (const weaker of ["codex", "antigravity", "grok"])
        assert.equal((yield* Effect.flip(setup(weaker)))._tag, "RuntimePolicyConsultationError");
      const agreed = yield* saved("setup-agreed", setupRow(true));
      for (const opened of [yield* setup("claudeAgent"), yield* agreed("codex")])
        assert.deepEqual([opened.rolePolicy, opened.interactionMode], [readOnly, "plan"]);

      // A row that can't be read stops the chat; it never runs without its limits.
      const damaged = yield* saved("damaged", '{"readOnly":"yes"}');
      assert.equal((yield* Effect.flip(damaged("claudeAgent")))._tag, "RuntimePolicyResolveError");
    }),
  );

  it.effect(
    "disables auto-memory on blind review subagents and disableAutoMemory role policies",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const store = yield* WorkflowRolePolicyStore;
        const now = yield* DateTime.now;
        const base = makeThread({ now, worktreePath: null });
        const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "any" };
        const codex = { instanceId: providerInstanceId, model: "any" };

        const normal = yield* policy.resolve({ thread: base, modelSelection: claude });
        assert.isUndefined(normal.disableAutoMemory);

        const implSubagent: OrchestrationV2AppThread = {
          ...base,
          id: ThreadId.make("thread:impl-subagent"),
          lineage: {
            parentThreadId: base.id,
            relationshipToParent: "subagent",
            rootThreadId: base.id,
            delegatedRole: "implementation",
          },
        };
        const resolvedImpl = yield* policy.resolve({
          thread: implSubagent,
          modelSelection: claude,
        });
        assert.isUndefined(resolvedImpl.disableAutoMemory);

        const reviewSubagent: OrchestrationV2AppThread = {
          ...base,
          id: ThreadId.make("thread:review-subagent"),
          lineage: {
            parentThreadId: base.id,
            relationshipToParent: "subagent",
            rootThreadId: base.id,
            delegatedRole: "review",
          },
        };
        const resolvedReview = yield* policy.resolve({
          thread: reviewSubagent,
          modelSelection: claude,
          includeWorkspace: false,
        });
        assert.isTrue(resolvedReview.disableAutoMemory);

        const criticId = ThreadId.make("thread:workflow-blind-critic");
        yield* store.bindImmutable(criticId, { readOnly: true, disableAutoMemory: true });
        const criticThread = { ...base, id: criticId };
        const resolvedClaudeCritic = yield* policy.resolve({
          thread: criticThread,
          modelSelection: claude,
        });
        assert.isTrue(resolvedClaudeCritic.disableAutoMemory);
        // Non-Claude workflow critics keep running without failing closed.
        const resolvedCodexCritic = yield* policy.resolve({
          thread: criticThread,
          modelSelection: codex,
        });
        assert.isTrue(resolvedCodexCritic.disableAutoMemory);
      }),
  );
});
