import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as DispatchPolicy from "../orchestration-v2/DispatchPolicy.ts";
import { editRow, makePolicyWriter } from "../orchestration-v2/testkit/DispatchPolicyFixture.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import { layerMcpHttpServer, layerRemoteDelegation } from "../server.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import { PreviewAutomationBroker } from "./PreviewAutomationBroker.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { IssueService } from "../issue/IssueService.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
const decodeCreateThreadsResult = Schema.decodeUnknownEffect(OrchestratorMcpCreateThreadsResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    return {
      ...transcript,
      entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = stored.get(name);
        if (existing) return existing;
        const value = new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    list: () => Effect.succeed({ tasks: [] }),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    deleteForThread: () => Effect.die("unused in this test"),
    moveThreadTasks: () => Effect.die("unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

/** The real tools over `layerOrchestration`; only the providers and unused services are fake. */
const layerToolkitTest = <A, E, R, E2, R2>(
  layerOrchestration: Layer.Layer<A, E, R>,
  layerAdapters: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2, E2, R2>,
  providers: ReadonlyArray<ServerProvider>,
  layerSettings = ServerSettings.layerTest(),
) =>
  layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerOrchestration),
    Layer.provide(layerAdapters),
    Layer.provide(ProviderRegistryMock.layer(providers)),
    Layer.provide(layerSettings),
    Layer.provide(layerUnusedScheduledTaskStub),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
    ),
    Layer.provideMerge(
      SecretRequests.layer.pipe(
        Layer.provide(layerMemorySecretStore),
        Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        Layer.provide(layerOrchestration),
      ),
    ),
    Layer.provide(
      Layer.merge(Layer.mock(RemoteDelegation.RemoteDelegation)({}), HandoffTestkit.layerUnused),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const claudeInstanceId = ProviderInstanceId.make("claudeAgent_2");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const olderOpus = "claude-opus-4-8";
const currentOpus = "claude-opus-5-5";
const currentSonnet = "claude-sonnet-5-5";
const currentHaiku = "claude-haiku-5-5";
const currentSol = "gpt-6.1-sol";
// Numbered below `currentSol` and still current: age is what the catalog declares.
const currentLuna = "gpt-6-luna";

const catalogModel = (
  slug: string,
  extra: { readonly isLegacy?: boolean; readonly aliases?: ReadonlyArray<string> } = {},
) => ({ slug, name: slug, isCustom: false, capabilities: null, ...extra });
// The older Opus is first and carries no legacy mark, so its rows rest on the version alone.
const claudeCatalog = [
  catalogModel(olderOpus),
  catalogModel(currentOpus),
  catalogModel(currentSonnet),
  catalogModel(currentHaiku),
  catalogModel("claude-sonnet-4-6", { isLegacy: true }),
  catalogModel("claude-haiku-4-5", { isLegacy: true, aliases: ["haiku-4.5"] }),
];
const codexCatalog = [
  catalogModel(currentSol),
  catalogModel(currentLuna),
  catalogModel("gpt-6-sol", { isLegacy: true }),
  catalogModel("gpt-5.6-luna", { isLegacy: true }),
];

const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityModel = "gemini-4-neon";
const reasoningEffort = (value: string) => ({ id: "reasoningEffort", value });
// An agent's own reasoning control: only its `role` marks it as the effort.
const thinking = (value: string) => ({ id: "thinking", value });
const dispatchParentSelection = {
  instanceId: codexInstanceId,
  model: currentSol,
  options: [reasoningEffort("medium")],
} satisfies ModelSelection;

/** A Codex parent on Sol `medium` with an open turn, and an Antigravity instance to delegate to. */
const makeDispatchFixture = Effect.fn("makeDispatchFixture")(function* (label: string) {
  const cwd = yield* checkpointWorkspace(`delegated-dispatch-${label}`);
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const codexTurnCount = yield* Ref.make(0);
  const holdParent = yield* Deferred.make<void>();
  const codex = makeCapturingCodexAdapter(turns, {
    response: "Done.",
    modelSelection: dispatchParentSelection,
    // Only the parent's turn, the first, stays open; children finish at once.
    holdTurn: Ref.getAndUpdate(codexTurnCount, (count) => count + 1).pipe(
      Effect.flatMap((count) => (count === 0 ? Deferred.await(holdParent) : Effect.void)),
    ),
  });
  const antigravity = makeCapturingCodexAdapter(
    turns,
    {
      response: "Done.",
      modelSelection: { instanceId: antigravityInstanceId, model: antigravityModel },
    },
    { driver: antigravityDriver, instanceId: antigravityInstanceId },
  );
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([codex, antigravity]);
  const providers = [
    makeProviderSnapshot({
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      model: currentSol,
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: ["low", "medium", "high", "ultra"].map((id) => ({ id, label: id })),
        },
      ],
    }),
    makeProviderSnapshot({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      model: antigravityModel,
      optionDescriptors: [
        {
          id: "thinking",
          role: "reasoning",
          label: "Thinking",
          type: "select",
          options: ["low", "high"].map((id) => ({ id, label: id })),
        },
      ],
    }),
  ];
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: `delegated-dispatch-${label}`, runtimePolicyOverride: { cwd } },
    layerAdapters,
  ).pipe(Layer.provide(ProviderRegistryMock.layer(providers)));
  const layerSettings = ServerSettings.layerTest({
    providerInstances: {
      [antigravityInstanceId]: { driver: antigravityDriver, enabled: true },
    },
  });
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(layerSettings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  return {
    cwd,
    turns,
    layer: layerToolkitTest(layerOrchestration, layerAdapters, providers, layerSettings),
  };
});

/** The MCP caller that a dispatch parent's provider session presents. */
const dispatchParentInvocation = (
  parentSelection: ModelSelection,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment:dispatch"),
  requestNamespace: "mcp-provider-session-dispatch",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "mcp-provider-session-dispatch",
    providerInstanceId: parentSelection.instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

/** Starts the fixture's parent turn and returns what a test needs to act as its MCP caller. */
const startDispatchParent = Effect.fn("startDispatchParent")(function* (
  cwd: string,
  parentSelection: ModelSelection = dispatchParentSelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentCreate = yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:dispatch-parent:create"),
    threadId: parentThreadId,
    projectId,
    title: "Dispatch parent",
    modelSelection: parentSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:dispatch-parent:start"),
    threadId: parentThreadId,
    messageId: MessageId.make("message:dispatch-parent:start"),
    text: parentPrompt,
    attachments: [],
    modelSelection: parentSelection,
    dispatchMode: { type: "start_immediately" },
  });
  yield* orchestrator
    .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence: parentCreate.sequence })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running",
      ),
      Stream.runHead,
    );
  const parentRun = ThreadManagementService.latestActiveRun(
    yield* orchestrator.getThreadProjection(parentThreadId),
  );
  if (parentRun?.rootNodeId == null) throw new Error("expected the parent's active run");
  const invocation = dispatchParentInvocation(parentSelection);
  const callTool = (name: string, args: Record<string, unknown>) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  return {
    orchestrator,
    callTool,
    parentRun: { id: parentRun.id, rootNodeId: parentRun.rootNodeId },
  };
});

const solModel = "gpt-6.2-sol";
const solAlias = "sol-latest";
const astraModel = "gpt-6.2-astra";
const fableModel = "claude-fable-5-2";
const siblingClaudeInstanceId = ProviderInstanceId.make("claudeAgent");
const effort = (value: string) => ({ id: "effort", value });
const serviceTier = (value: string) => ({ id: "serviceTier", value });
const selectOption = (id: string, values: ReadonlyArray<string>, role?: "reasoning") =>
  ({
    id,
    label: id,
    type: "select",
    options: values.map((value) => ({ id: value, label: value })),
    ...(role === undefined ? {} : { role }),
  }) satisfies ProviderOptionDescriptor;
const toggleOption = (id: string) =>
  ({ id, label: id, type: "boolean" }) satisfies ProviderOptionDescriptor;
const describedModel = (
  slug: string,
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
  aliases?: ReadonlyArray<string>,
) => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: { optionDescriptors },
  ...(aliases === undefined ? {} : { aliases }),
});
const codexPolicyOptions = [
  selectOption("reasoningEffort", ["low", "medium", "high", "ultra"]),
  selectOption("serviceTier", ["default", "fast"]),
];
const claudePolicyOptions = [
  selectOption("effort", ["low", "medium", "high", "xhigh", "max"]),
  toggleOption("fastMode"),
  toggleOption("ultracode"),
];
const claudePolicyModels = [
  describedModel(currentOpus, claudePolicyOptions),
  describedModel(fableModel, claudePolicyOptions),
];
// Sol is listed first, so an unnamed switch to Codex resolves to it upstream.
const policyProviders: ReadonlyArray<ServerProvider> = [
  {
    ...makeProviderSnapshot({
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      model: solModel,
    }),
    models: [
      describedModel(solModel, codexPolicyOptions, [solAlias]),
      describedModel(astraModel, codexPolicyOptions),
    ],
  },
  ...[claudeInstanceId, siblingClaudeInstanceId].map((instanceId) => ({
    ...makeProviderSnapshot({ instanceId, driver: claudeDriver, model: currentOpus }),
    models: claudePolicyModels,
  })),
  makeProviderSnapshot({
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    model: antigravityModel,
    optionDescriptors: [selectOption("thinking", ["low", "high"], "reasoning")],
  }),
];

const opusParent = {
  instanceId: claudeInstanceId,
  model: currentOpus,
  options: [effort("high")],
} satisfies ModelSelection;
const solParent = (...options: ReadonlyArray<{ readonly id: string; readonly value: string }>) =>
  ({ instanceId: codexInstanceId, model: solModel, options }) satisfies ModelSelection;

/**
 * A parent on `parentSelection` with an open turn and every provider the policy names. `layer`
 * reads the policy from `<stateDir>/orchestration-policy.json` with `layerFromPath`; the pieces
 * it is built from also serve the production layers in `server.ts`.
 */
const makePolicyFixture = Effect.fn("makePolicyFixture")(function* (
  label: string,
  parentSelection: ModelSelection,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* checkpointWorkspace(`delegated-policy-${label}`);
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-dispatch-policy-" });
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  yield* fileSystem.makeDirectory(stateDir, { recursive: true });
  const policyPath = path.join(stateDir, "orchestration-policy.json");
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const sessions = yield* Ref.make<ReadonlyArray<string>>([]);
  const turnCount = yield* Ref.make(0);
  const holdParent = yield* Deferred.make<void>();
  // Only the parent's turn, the first, stays open; children finish at once.
  const holdTurn = Ref.getAndUpdate(turnCount, (count) => count + 1).pipe(
    Effect.flatMap((count) => (count === 0 ? Deferred.await(holdParent) : Effect.void)),
  );
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(
    policyProviders.map((provider) => {
      const adapter = makeCapturingCodexAdapter(
        turns,
        {
          response: "Done.",
          modelSelection: { instanceId: provider.instanceId, model: parentSelection.model },
          holdTurn,
        },
        { driver: provider.driver, instanceId: provider.instanceId },
      );
      return {
        ...adapter,
        openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
          Ref.update(sessions, (models) => [...models, input.modelSelection.model]).pipe(
            Effect.andThen(adapter.openSession(input)),
          ),
      };
    }),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: `delegated-policy-${label}`, runtimePolicyOverride: { cwd } },
    layerAdapters,
  ).pipe(Layer.provide(ProviderRegistryMock.layer(policyProviders)));
  const layerSettings = ServerSettings.layerTest({
    providerInstances: {
      [claudeInstanceId]: { driver: claudeDriver, enabled: true },
      [siblingClaudeInstanceId]: { driver: claudeDriver, enabled: true },
      [antigravityInstanceId]: { driver: antigravityDriver, enabled: true },
    },
  });
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(layerSettings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel !== "Warn") return;
    warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  const layerLogger = Logger.layer([logger], { mergeWithExisting: false });
  return {
    cwd,
    parent: parentSelection,
    turns,
    sessions,
    writePolicy: makePolicyWriter(policyPath),
    /** Warnings the reader logged about this fixture's policy file. */
    policyWarnings: () => warnings.filter((warning) => warning.includes(policyPath)),
    layerOrchestration,
    layerSettings,
    layerLogger,
    layerServerConfig: ServerConfig.layerTest(cwd, baseDir),
    layer: layerToolkitTest(layerOrchestration, layerAdapters, policyProviders, layerSettings).pipe(
      Layer.provide(DispatchPolicy.layerFromPath(policyPath)),
      Layer.provideMerge(layerLogger),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  };
});

const productionMcpToken = "dispatch-policy-provider-token";
const peerEnvironmentId = EnvironmentId.make("environment:peer");

/**
 * A linked environment that lists Sol on its Codex instance and launches nothing. Each tool
 * forwarded to it is recorded in `forwarded`.
 */
const layerFakePeer = (forwarded: Array<string>) =>
  Layer.mergeAll(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, tool) =>
        Effect.sync(() => forwarded.push(tool.name)).pipe(
          Effect.andThen(
            tool.name === "orchestrator_capabilities"
              ? Effect.succeed({
                  providers: [
                    {
                      providerInstanceId: codexInstanceId,
                      driverKind: ProviderDriverKind.make("codex"),
                      displayName: null,
                      models: [
                        {
                          id: solModel,
                          options: [{ id: "reasoningEffort", values: ["medium", "ultra"] }],
                        },
                      ],
                      canRunChildTask: true,
                      canRunCrossProviderChildTask: true,
                      constraints: [],
                    },
                  ],
                } as never)
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `The fake peer runs no ${tool.name}.`,
                  }),
                ),
          ),
        ),
    }),
    Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone }),
  );

/**
 * The /mcp server and linked delegation exactly as `server.ts` builds them, over the fixture's
 * orchestration and a fake peer. The other services they declare are stand-ins that no
 * `delegate_task` reaches.
 */
const layerProductionMcp = (
  fixture: Effect.Success<ReturnType<typeof makePolicyFixture>>,
  forwarded: Array<string>,
) =>
  layerMcpHttpServer.pipe(
    Layer.provide(layerRemoteDelegation),
    Layer.provide(
      Layer.mergeAll(
        fixture.layerOrchestration,
        fixture.layerSettings,
        fixture.layerServerConfig,
        ProviderRegistryMock.layer(policyProviders),
        ModelManifest.layerTest,
        SqlitePersistence.layerMemory,
        ThreadViewers.layer,
        MilestoneHub.layer,
        layerMemorySecretStore,
        layerUnusedScheduledTaskStub,
        HandoffTestkit.layerUnused,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed(
            policyProviders.map(({ instanceId }) => ({ instanceId }) as ProviderInstance),
          ),
        }),
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          observeTools: () => Effect.void,
          touch: () => Effect.void,
          resolve: (token) =>
            Effect.succeed(
              token === productionMcpToken ? dispatchParentInvocation(fixture.parent) : undefined,
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
        layerFakePeer(forwarded),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        McpProviderSessions.layer,
        Layer.mock(AssetSigner)({}),
        Layer.mock(DeviceService)({}),
        Layer.mock(DocumentText)({}),
        Layer.mock(EnvironmentAuth)({}),
        Layer.mock(EnvironmentThemeService)({}),
        Layer.mock(FeedbackStore)({}),
        Layer.mock(GitManager)({}),
        Layer.mock(GitWorkflowService)({}),
        Layer.mock(HostResources)({}),
        Layer.mock(IssueService)({}),
        Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
        Layer.mock(McpSignIn)({}),
        Layer.mock(PreviewAutomationBroker)({}),
        Layer.mock(PreviewBrowser)({}),
        Layer.mock(PreviewManager)({}),
        Layer.mock(ProjectCloneTracker)({}),
        Layer.mock(ProjectSetupScriptRunner)({}),
        Layer.mock(PullRequestReviewGuideService)({}),
        Layer.mock(PullRequestService)({ servesProject: () => Effect.succeed(false) }),
        Layer.mock(RepositoryIdentityResolver)({}),
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(dispatchParentInvocation(opusParent).environmentId),
        }),
        Layer.mock(SourceControlRepositoryService)({}),
        Layer.mock(TaskFolders)({}),
        Layer.mock(ThreadImportService)({}),
        Layer.mock(ThreadIssueService)({}),
        Layer.mock(ThreadSearch)({}),
        Layer.mock(VcsStatusBroadcaster)({}),
        Layer.mock(Workflows)({}),
        Layer.mock(WorkspaceFolders)({}),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** Calls a tool on the served /mcp endpoint as the dispatch parent's provider session. */
const callServedTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.bearerToken(productionMcpToken)),
    );
    const response = yield* http.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-method": "tools/call",
        "mcp-name": name,
        "mcp-protocol-version": "2026-07-28",
      },
      body: HttpBody.text(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "dispatch-policy", version: "1.0.0" },
            },
          },
        }),
        "application/json",
      ),
    });
    const body = (yield* response.json) as { readonly result?: McpSchema.CallToolResult } | null;
    if (body?.result === undefined) {
      return yield* Effect.die(new Error(`HTTP ${response.status} returned no tool result.`));
    }
    return body.result;
  });

const childTurnsOf = (turns: Ref.Ref<ReadonlyArray<CapturedTurn>>) =>
  Effect.map(Ref.get(turns), (captured) =>
    captured
      .filter((turn) => turn.threadId !== parentThreadId)
      .map((turn) => [turn.model, turn.options ?? []]),
  );

const toolFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { readonly code: string; readonly message: string })
    : undefined;
};

/** Waits until `childThreadId`'s run completes. */
const childRunCompleted = (childThreadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.streamStoredEventsFrom({ threadId: childThreadId, afterSequence: 0 }).pipe(
      Stream.filter(
        (stored) =>
          (stored.event.type === "run.created" || stored.event.type === "run.updated") &&
          stored.event.payload.status === "completed",
      ),
      Stream.runHead,
    ),
  );

type PolicyEffort = { readonly id: string; readonly value: string };
interface PolicyCase {
  readonly label: string;
  readonly parent: ModelSelection;
  readonly target?: Record<string, unknown>;
  readonly role?: string;
  /** The refusal's message; nothing may start. */
  readonly refusal?: string;
  /** Otherwise, the reply's record and the options the child runs with. */
  readonly dispatch?: {
    readonly model: string;
    readonly effort: PolicyEffort | null;
    readonly effortSource: string;
  };
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

const unnamedCodexRefusal = `Name target.model when delegating to codex. Choices: ${solModel}, ${astraModel}.`;
const solLockRefusal = `${solModel} runs only at reasoningEffort "ultra". Pass target.options.reasoningEffort: "ultra".`;
const astraMissingRefusal = `${astraModel} needs an explicit target.options.reasoningEffort: one of "high", "ultra".`;

const policyCases: ReadonlyArray<PolicyCase> = [
  // AC-007
  {
    label: "unnamed-codex-review",
    parent: opusParent,
    target: { providerInstanceId: codexInstanceId },
    role: "review",
    refusal: unnamedCodexRefusal,
  },
  {
    label: "unnamed-codex",
    parent: opusParent,
    target: { providerInstanceId: codexInstanceId },
    refusal: unnamedCodexRefusal,
  },
  {
    label: "driver-only-codex",
    parent: opusParent,
    target: { driverKind: "codex" },
    refusal: unnamedCodexRefusal,
  },
  {
    label: "sibling-claude-unnamed",
    parent: opusParent,
    target: { providerInstanceId: siblingClaudeInstanceId },
    refusal: `Name target.model when delegating to claudeAgent. Choices: ${currentOpus}, ${fableModel}.`,
  },
  {
    label: "same-instance-inherits",
    parent: { ...opusParent, options: [effort("medium"), { id: "fastMode", value: true }] },
    target: { providerInstanceId: claudeInstanceId },
    dispatch: { model: currentOpus, effort: effort("medium"), effortSource: "inherited" },
    options: [effort("medium"), { id: "fastMode", value: true }],
  },
  // AC-008
  {
    label: "sol-filled",
    parent: opusParent,
    target: { providerInstanceId: codexInstanceId, model: solModel },
    dispatch: { model: solModel, effort: reasoningEffort("ultra"), effortSource: "policy-default" },
    options: [reasoningEffort("ultra")],
  },
  {
    label: "sol-medium",
    parent: opusParent,
    target: {
      providerInstanceId: codexInstanceId,
      model: solModel,
      options: [reasoningEffort("medium")],
    },
    refusal: solLockRefusal,
  },
  {
    label: "inherited-sol-medium",
    parent: solParent(reasoningEffort("medium")),
    refusal: solLockRefusal,
  },
  {
    label: "opus-from-fable",
    parent: { instanceId: claudeInstanceId, model: fableModel, options: [effort("xhigh")] },
    target: { model: currentOpus },
    dispatch: { model: currentOpus, effort: effort("high"), effortSource: "policy-default" },
    options: [effort("high")],
  },
  {
    label: "astra-from-claude",
    parent: opusParent,
    target: { providerInstanceId: codexInstanceId, model: astraModel },
    refusal: astraMissingRefusal,
  },
  {
    label: "astra-medium",
    parent: opusParent,
    target: {
      providerInstanceId: codexInstanceId,
      model: astraModel,
      options: [reasoningEffort("medium")],
    },
    refusal: `${astraModel} runs at reasoningEffort "high" or "ultra", not "medium". Pass one of them.`,
  },
  ...(["high", "ultra"] as const).map((value): PolicyCase => ({
    label: `astra-${value}`,
    parent: opusParent,
    target: {
      providerInstanceId: codexInstanceId,
      model: astraModel,
      options: [reasoningEffort(value)],
    },
    dispatch: { model: astraModel, effort: reasoningEffort(value), effortSource: "explicit" },
    options: [reasoningEffort(value)],
  })),
  {
    label: "astra-inherited-medium",
    parent: {
      instanceId: codexInstanceId,
      model: astraModel,
      options: [reasoningEffort("medium")],
    },
    dispatch: { model: astraModel, effort: reasoningEffort("medium"), effortSource: "inherited" },
    options: [reasoningEffort("medium")],
  },
  {
    label: "astra-cleared",
    parent: { instanceId: codexInstanceId, model: astraModel, options: [reasoningEffort("high")] },
    target: { options: [] },
    refusal: astraMissingRefusal,
  },
  {
    label: "gemini-unchanged",
    parent: opusParent,
    target: { providerInstanceId: antigravityInstanceId, model: antigravityModel },
    dispatch: { model: antigravityModel, effort: null, effortSource: "provider-default" },
    options: [],
  },
  {
    label: "opus-low-kept",
    parent: solParent(reasoningEffort("ultra")),
    target: { providerInstanceId: claudeInstanceId, model: currentOpus, options: [effort("low")] },
    dispatch: { model: currentOpus, effort: effort("low"), effortSource: "explicit" },
    options: [effort("low")],
  },
  // AC-009
  ...[{}, []].map((cleared): PolicyCase => ({
    label: `clear-sol-service-tier-${JSON.stringify(cleared)}`,
    parent: solParent(reasoningEffort("medium"), serviceTier("fast")),
    target: { options: cleared },
    dispatch: { model: solModel, effort: reasoningEffort("ultra"), effortSource: "policy-default" },
    options: [reasoningEffort("ultra")],
  })),
  {
    label: "service-tier-kept",
    parent: opusParent,
    target: {
      providerInstanceId: codexInstanceId,
      model: solModel,
      options: [serviceTier("fast")],
    },
    dispatch: { model: solModel, effort: reasoningEffort("ultra"), effortSource: "policy-default" },
    options: [serviceTier("fast"), reasoningEffort("ultra")],
  },
  {
    label: "claude-toggles-kept",
    parent: solParent(reasoningEffort("ultra")),
    target: {
      providerInstanceId: claudeInstanceId,
      model: currentOpus,
      options: [
        { id: "fastMode", value: true },
        { id: "ultracode", value: true },
      ],
    },
    dispatch: { model: currentOpus, effort: effort("high"), effortSource: "policy-default" },
    options: [{ id: "fastMode", value: true }, { id: "ultracode", value: true }, effort("high")],
  },
  {
    label: "alias",
    parent: opusParent,
    target: { providerInstanceId: codexInstanceId, model: solAlias },
    dispatch: { model: solAlias, effort: reasoningEffort("ultra"), effortSource: "policy-default" },
    options: [reasoningEffort("ultra")],
  },
];

describe("orchestrator MCP toolkit", () => {
  // With no model named, another instance resolves to its first listed one (here the older Opus)
  // and the caller's own instance inherits the parent's, which a person chose.
  it.live.each([
    {
      label: "requested-opus",
      instanceId: claudeInstanceId,
      model: olderOpus,
      stale: [olderOpus],
    },
    {
      label: "defaulted-opus",
      instanceId: claudeInstanceId,
      stale: [olderOpus],
      mayReplace: true,
    },
    {
      label: "unverified-opus",
      instanceId: claudeInstanceId,
      model: olderOpus,
      stale: [olderOpus],
      hasCatalog: false,
    },
    {
      label: "legacy-sonnet",
      instanceId: claudeInstanceId,
      model: "claude-sonnet-4-6",
      stale: ["claude-sonnet-4-6"],
    },
    {
      label: "legacy-haiku-alias",
      instanceId: claudeInstanceId,
      model: "haiku-4.5",
      stale: ["haiku-4.5", "claude-haiku-4-5"],
    },
    {
      label: "legacy-codex",
      instanceId: codexInstanceId,
      model: "gpt-6-sol",
      stale: ["gpt-6-sol"],
    },
    {
      label: "inherited-legacy-codex",
      instanceId: codexInstanceId,
      parentModel: "gpt-5.6-luna",
      stale: ["gpt-5.6-luna"],
    },
    {
      label: "bundled-legacy-codex",
      instanceId: codexInstanceId,
      model: "gpt-5.5",
      stale: ["gpt-5.5"],
      hasCodexCatalog: false,
    },
  ])(
    "never starts a delegated provider on an outdated model: $label",
    ({
      label,
      instanceId,
      model,
      stale,
      parentModel = currentSol,
      mayReplace = false,
      hasCatalog = true,
      hasCodexCatalog = true,
    }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`delegated-model-floor-${label}`);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const sessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const codexTurnCount = yield* Ref.make(0);
        const holdParent = yield* Deferred.make<void>();
        const parentSelection = { instanceId: codexInstanceId, model: parentModel };
        const claude = makeCapturingCodexAdapter(
          turns,
          {
            response: "Done.",
            modelSelection: { instanceId: claudeInstanceId, model: currentOpus },
          },
          { driver: claudeDriver, instanceId: claudeInstanceId },
        );
        const codex = makeCapturingCodexAdapter(turns, {
          response: "Done.",
          modelSelection: parentSelection,
          // Only the parent's turn, the first, stays open; Codex children finish at once.
          holdTurn: Ref.getAndUpdate(codexTurnCount, (count) => count + 1).pipe(
            Effect.flatMap((count) => (count === 0 ? Deferred.await(holdParent) : Effect.void)),
          ),
        });
        const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(
          [codex, claude].map((adapter) => ({
            ...adapter,
            openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
              Ref.update(sessions, (models) => [...models, input.modelSelection.model]).pipe(
                Effect.andThen(adapter.openSession(input)),
              ),
          })),
        );
        const providers = [
          {
            ...makeProviderSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: currentSol,
            }),
            models: hasCodexCatalog ? codexCatalog : [],
          },
          {
            ...makeProviderSnapshot({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              model: olderOpus,
            }),
            models: hasCatalog ? claudeCatalog : [],
          },
        ];
        const layerManifest = hasCodexCatalog
          ? Layer.empty
          : Layer.effect(
              ModelCatalog.ModelCatalog,
              Effect.map(ModelCatalog.ModelCatalog, (catalog) => ({
                ...catalog,
                current: (driver) =>
                  driver === "codex" ? Effect.undefined : catalog.current(driver),
              })),
            ).pipe(Layer.provide(ModelManifest.layerTest));
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: `delegated-model-floor-${label}`, runtimePolicyOverride: { cwd } },
          layerAdapters,
        ).pipe(Layer.provide(ProviderRegistryMock.layer(providers)), Layer.provide(layerManifest));
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [claudeInstanceId]: { driver: claudeDriver, enabled: true } },
        });
        const layerOrchestration = Layer.merge(
          layerOrchestrator,
          ThreadManagementService.layer.pipe(
            Layer.provide(layerOrchestrator),
            Layer.provide(layerSettings),
            Layer.provide(
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
        const layerTest = layerToolkitTest(
          layerOrchestration,
          layerAdapters,
          providers,
          layerSettings,
        ).pipe(Layer.provide(layerManifest));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const server = yield* McpServer.McpServer;
          const parentCreate = yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:model-floor-parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "Model floor parent",
            modelSelection: parentSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:model-floor-parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:model-floor-parent:start"),
            text: parentPrompt,
            attachments: [],
            modelSelection: parentSelection,
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: parentCreate.sequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "provider-turn.updated" &&
                  stored.event.payload.status === "running",
              ),
              Stream.runHead,
            );
          const invocation: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:model-floor"),
            requestNamespace: "mcp-provider-session-model-floor",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "mcp-provider-session-model-floor",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          // The parent's own session is open by now; everything later belongs to delegation.
          const parentSessionCount = (yield* Ref.get(sessions)).length;
          /** Delegates and waits until the call is refused or the child's run ends. */
          const delegate = (
            clientRequestId: string,
            providerInstanceId: ProviderInstanceId,
            requested?: string,
          ) =>
            Effect.gen(function* () {
              const call = yield* server
                .callTool({
                  name: "delegate_task",
                  arguments: {
                    task: `Report for ${clientRequestId}.`,
                    target: {
                      providerInstanceId,
                      ...(requested === undefined ? {} : { model: requested }),
                    },
                    mode: "async",
                    clientRequestId,
                  },
                })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );
              if (call.isError === true) {
                return { status: "refused", reason: JSON.stringify(call.content) };
              }
              const started = yield* decodeDelegateTaskResult(call.structuredContent).pipe(
                Effect.orDie,
              );
              const childThreadId = localChild(started.childThreadId);
              const ended = yield* orchestrator
                .streamStoredEventsFrom({ threadId: childThreadId, afterSequence: 0 })
                .pipe(
                  Stream.filter(
                    (stored) =>
                      (stored.event.type === "run.created" ||
                        stored.event.type === "run.updated") &&
                      ["completed", "failed", "cancelled", "interrupted"].includes(
                        stored.event.payload.status,
                      ),
                  ),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                );
              const child = yield* orchestrator.getThreadProjection(childThreadId);
              return {
                status:
                  ended.event.type === "run.created" || ended.event.type === "run.updated"
                    ? ended.event.payload.status
                    : "unknown",
                reason: child.turnItems
                  .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
                  .join("\n"),
              };
            });
          const childTurnModels = Effect.map(Ref.get(turns), (captured) =>
            captured.filter((turn) => turn.threadId !== parentThreadId).map((turn) => turn.model),
          );
          const startedModels = Effect.gen(function* () {
            return [
              ...(yield* Ref.get(sessions)).slice(parentSessionCount),
              ...(yield* childTurnModels),
            ];
          });
          const expectNoStaleStart = Effect.gen(function* () {
            const started = yield* startedModels;
            for (const name of stale) expect(started).not.toContain(name);
          });

          const blocked = yield* delegate("outdated", instanceId, model);
          yield* expectNoStaleStart;
          if (!mayReplace) {
            // Refused at the call, or a failed run: either way nothing reached a provider.
            expect(yield* startedModels).toEqual([]);
            expect(["refused", "failed"]).toContain(blocked.status);
            expect(stale.some((name) => blocked.reason.includes(name))).toBe(true);
            if (blocked.status === "refused") {
              expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual(
                [],
              );
            }
          }

          // Without a Claude catalog only a non-Opus Claude model can still be vouched for.
          const controls: ReadonlyArray<readonly [ProviderInstanceId, string]> = hasCatalog
            ? [
                [claudeInstanceId, currentOpus],
                [claudeInstanceId, currentSonnet],
                [claudeInstanceId, currentHaiku],
                [codexInstanceId, currentSol],
                [codexInstanceId, currentLuna],
              ]
            : [[claudeInstanceId, currentHaiku]];
          const turnsBefore = (yield* childTurnModels).length;
          for (const [controlInstanceId, current] of controls) {
            expect(yield* delegate(`current-${current}`, controlInstanceId, current)).toMatchObject(
              { status: "completed" },
            );
          }
          expect((yield* childTurnModels).slice(turnsBefore)).toEqual(
            controls.map(([, current]) => current),
          );
          yield* expectNoStaleStart;
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.live.each([
    {
      label: "explicit-async",
      mode: "async",
      target: { providerInstanceId: codexInstanceId, options: [reasoningEffort("high")] },
      dispatch: {
        model: currentSol,
        effort: reasoningEffort("high"),
        effortSource: "explicit",
      },
      options: [reasoningEffort("high")],
    },
    {
      label: "explicit-wait",
      mode: "wait",
      target: { providerInstanceId: codexInstanceId, options: [reasoningEffort("high")] },
      dispatch: {
        model: currentSol,
        effort: reasoningEffort("high"),
        effortSource: "explicit",
      },
      options: [reasoningEffort("high")],
    },
    {
      label: "inherited",
      mode: "async",
      dispatch: {
        model: currentSol,
        effort: reasoningEffort("medium"),
        effortSource: "inherited",
      },
      options: [reasoningEffort("medium")],
    },
    {
      label: "cleared",
      mode: "async",
      target: { options: [] },
      dispatch: { model: currentSol, effort: null, effortSource: "provider-default" },
      options: [],
    },
    {
      label: "antigravity-suffix",
      mode: "async",
      target: { providerInstanceId: antigravityInstanceId, model: `${antigravityModel}-high` },
      dispatch: { model: antigravityModel, effort: thinking("high"), effortSource: "explicit" },
      options: [thinking("high")],
    },
    {
      label: "antigravity-suffix-overridden",
      mode: "async",
      target: {
        providerInstanceId: antigravityInstanceId,
        model: `${antigravityModel}-high`,
        options: [thinking("low")],
      },
      dispatch: { model: antigravityModel, effort: thinking("low"), effortSource: "explicit" },
      options: [thinking("low")],
    },
    {
      label: "antigravity-suffix-cleared",
      mode: "async",
      target: {
        providerInstanceId: antigravityInstanceId,
        model: `${antigravityModel}-high`,
        options: [],
      },
      dispatch: { model: antigravityModel, effort: null, effortSource: "provider-default" },
      options: [],
    },
  ] as const)(
    "returns how delegate_task chose model and effort: $label",
    ({ label, mode, target, dispatch, options }) =>
      Effect.gen(function* () {
        const fixture = yield* makeDispatchFixture(label);
        yield* Effect.gen(function* () {
          const { orchestrator, callTool } = yield* startDispatchParent(fixture.cwd);
          const call = yield* callTool("delegate_task", {
            task: `Report for ${label}.`,
            ...(target === undefined ? {} : { target }),
            mode,
            clientRequestId: label,
          });
          expect(call.isError, JSON.stringify(call.content)).not.toBe(true);
          const started = yield* decodeDelegateTaskResult(call.structuredContent).pipe(
            Effect.orDie,
          );
          expect(started.dispatch).toEqual(dispatch);

          const childThreadId = localChild(started.childThreadId);
          yield* orchestrator
            .streamStoredEventsFrom({ threadId: childThreadId, afterSequence: 0 })
            .pipe(
              Stream.filter(
                (stored) =>
                  (stored.event.type === "run.created" || stored.event.type === "run.updated") &&
                  stored.event.payload.status === "completed",
              ),
              Stream.runHead,
            );
          const status = yield* callTool("task_status", { taskId: started.taskId });
          expect(
            (yield* decodeDelegateTaskResult(status.structuredContent).pipe(Effect.orDie)).dispatch,
          ).toEqual(dispatch);
          // The record matches what the child's provider was asked to run.
          const childTurns = (yield* Ref.get(fixture.turns)).filter(
            (turn) => turn.threadId === childThreadId,
          );
          expect(childTurns.map((turn) => [turn.model, turn.options ?? []])).toEqual([
            [dispatch.model, options],
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.live("reads a task recorded without a dispatch record back without one", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDispatchFixture("unrecorded");
      yield* Effect.gen(function* () {
        const { orchestrator, callTool, parentRun } = yield* startDispatchParent(fixture.cwd);
        const task = "Work recorded before dispatch records existed.";
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:dispatch-unrecorded"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task,
          modelSelection: dispatchParentSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        const recorded = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (candidate) => candidate.prompt === task,
        );
        if (recorded === undefined) throw new Error("expected the delegated task");
        const status = yield* callTool("task_status", { taskId: recorded.id });
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).not.toHaveProperty("dispatch");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.live("keeps a linked task's dispatch record while it waits and once it starts", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDispatchFixture("remote");
      yield* Effect.gen(function* () {
        const { orchestrator, parentRun } = yield* startDispatchParent(fixture.cwd);
        const task = "Work in a linked environment.";
        const dispatch = {
          model: currentSol,
          effort: reasoningEffort("ultra"),
          effortSource: "explicit",
        } as const;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:dispatch-remote"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task,
          driver: ProviderDriverKind.make("codex"),
          modelSelection: { ...dispatchParentSelection, options: [reasoningEffort("ultra")] },
          remoteChild: {
            environmentId: EnvironmentId.make("environment:dispatch-remote"),
            threadId: ThreadId.make("thread:dispatch-remote"),
            label: "Remote",
          },
          queued: true,
          dispatch,
        });
        const stored = Effect.map(orchestrator.getThreadProjection(parentThreadId), (parent) =>
          parent.subagents.find((candidate) => candidate.prompt === task),
        );
        const pending = yield* stored;
        if (pending === undefined) throw new Error("expected the linked task");
        expect(pending).toMatchObject({ status: "pending", dispatch });
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.start",
          commandId: CommandId.make("command:dispatch-remote:start"),
          parentThreadId,
          taskId: pending.id,
        });
        expect(yield* stored).toMatchObject({ status: "running", dispatch });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.live.each(policyCases)(
    "holds delegate_task to the dispatch policy: $label",
    ({ label, parent, target, role, refusal, dispatch, options }) =>
      Effect.gen(function* () {
        const fixture = yield* makePolicyFixture(label, parent);
        yield* Effect.gen(function* () {
          yield* fixture.writePolicy();
          const { orchestrator, callTool } = yield* startDispatchParent(fixture.cwd, parent);
          // The parent's own session is open by now; everything later belongs to delegation.
          const parentSessions = (yield* Ref.get(fixture.sessions)).length;
          const call = yield* callTool("delegate_task", {
            task: `Report for ${label}.`,
            ...(target === undefined ? {} : { target }),
            ...(role === undefined ? {} : { role }),
            mode: "async",
            clientRequestId: label,
          });
          if (refusal !== undefined) {
            expect(toolFailure(call)).toMatchObject({ code: "invalid_request", message: refusal });
            expect((yield* Ref.get(fixture.sessions)).slice(parentSessions)).toEqual([]);
            expect(yield* childTurnsOf(fixture.turns)).toEqual([]);
            expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
            return;
          }
          expect(call.isError, JSON.stringify(call.content)).not.toBe(true);
          const started = yield* decodeDelegateTaskResult(call.structuredContent).pipe(
            Effect.orDie,
          );
          expect(started.dispatch).toEqual(dispatch);
          yield* childRunCompleted(localChild(started.childThreadId));
          expect(yield* childTurnsOf(fixture.turns)).toEqual([[dispatch?.model, options]]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { label: "missing", edit: undefined },
    {
      label: "malformed-effort-option",
      edit: (raw: Parameters<typeof editRow>[0]) =>
        editRow(raw, currentOpus, { effortOption: "efort" }),
    },
  ])("dispatches as upstream with no valid policy: $label", ({ label, edit }) =>
    Effect.gen(function* () {
      const fixture = yield* makePolicyFixture(`fallback-${label}`, opusParent);
      yield* Effect.gen(function* () {
        if (edit !== undefined) yield* fixture.writePolicy(edit);
        const { callTool } = yield* startDispatchParent(fixture.cwd, opusParent);
        for (const clientRequestId of ["first", "second"]) {
          const call = yield* callTool("delegate_task", {
            task: `Report for ${clientRequestId}.`,
            target: { providerInstanceId: codexInstanceId },
            mode: "async",
            clientRequestId,
          });
          expect(call.isError, JSON.stringify(call.content)).not.toBe(true);
          const started = yield* decodeDelegateTaskResult(call.structuredContent).pipe(
            Effect.orDie,
          );
          expect(started.dispatch).toEqual({
            model: solModel,
            effort: null,
            effortSource: "provider-default",
          });
          yield* childRunCompleted(localChild(started.childThreadId));
        }
        expect(yield* childTurnsOf(fixture.turns)).toEqual([
          [solModel, []],
          [solModel, []],
        ]);
        expect(fixture.policyWarnings()).toHaveLength(1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("replays an accepted delegate_task with its first decision after a policy edit", () =>
    Effect.gen(function* () {
      const parent = solParent(reasoningEffort("ultra"));
      const fixture = yield* makePolicyFixture("replay-after-edit", parent);
      yield* Effect.gen(function* () {
        yield* fixture.writePolicy();
        const { orchestrator, callTool } = yield* startDispatchParent(fixture.cwd, parent);
        const parentSessions = (yield* Ref.get(fixture.sessions)).length;
        const delegateOpus = (clientRequestId: string) =>
          callTool("delegate_task", {
            task: "Report on the replayed delegation.",
            target: { providerInstanceId: claudeInstanceId, model: currentOpus },
            mode: "async",
            clientRequestId,
          }).pipe(
            Effect.flatMap((call) => decodeDelegateTaskResult(call.structuredContent)),
            Effect.orDie,
          );
        const filledHigh = {
          model: currentOpus,
          effort: effort("high"),
          effortSource: "policy-default",
        };

        const first = yield* delegateOpus("replay-after-edit");
        expect(first.dispatch).toEqual(filledHigh);
        yield* childRunCompleted(localChild(first.childThreadId));
        yield* fixture.writePolicy((raw) => editRow(raw, currentOpus, { defaultEffort: "xhigh" }));
        const replayed = yield* delegateOpus("replay-after-edit");
        expect(replayed.taskId).toBe(first.taskId);
        expect(replayed.dispatch).toEqual(filledHigh);
        expect((yield* Ref.get(fixture.sessions)).slice(parentSessions)).toEqual([currentOpus]);
        expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

        // The edit holds for the next new delegation.
        const next = yield* delegateOpus("after-edit");
        expect(next.dispatch).toEqual({ ...filledHigh, effort: effort("xhigh") });
        yield* childRunCompleted(localChild(next.childThreadId));
        expect(yield* childTurnsOf(fixture.turns)).toEqual([
          [currentOpus, [effort("high")]],
          [currentOpus, [effort("xhigh")]],
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("leaves create_threads to upstream dispatch under a policy", () =>
    Effect.gen(function* () {
      const fixture = yield* makePolicyFixture("create-threads-unchanged", opusParent);
      yield* Effect.gen(function* () {
        yield* fixture.writePolicy();
        const { callTool } = yield* startDispatchParent(fixture.cwd, opusParent);
        const call = yield* callTool("create_threads", {
          threads: [
            {
              prompt: "Work on Sol with no options.",
              target: { providerInstanceId: codexInstanceId, model: solModel },
            },
            {
              prompt: "Work on Codex with no model named.",
              target: { providerInstanceId: codexInstanceId },
            },
          ],
          clientRequestId: "create-threads-unchanged",
        });
        expect(call.isError, JSON.stringify(call.content)).not.toBe(true);
        const created = yield* decodeCreateThreadsResult(call.structuredContent).pipe(Effect.orDie);
        for (const thread of created.threads) yield* childRunCompleted(thread.threadId);
        expect(yield* childTurnsOf(fixture.turns)).toEqual([
          [solModel, []],
          [solModel, []],
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Task 5 adds a run-start failure here.
  it.live("holds delegate_task to the state folder's policy through server.ts's own /mcp", () =>
    Effect.gen(function* () {
      const parent = solParent(reasoningEffort("ultra"));
      const fixture = yield* makePolicyFixture("server-wiring", parent);
      const forwarded: Array<string> = [];
      // Serving forks the memo map, as in `server.ts`; the orchestration built before it is shared.
      const layerTest = HttpRouter.serve(layerProductionMcp(fixture, forwarded), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(fixture.layerOrchestration),
        Layer.provideMerge(fixture.layerLogger),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        yield* startDispatchParent(fixture.cwd, parent);
        const delegateOpus = (clientRequestId: string) =>
          callServedTool("delegate_task", {
            task: `Report for ${clientRequestId}.`,
            target: { providerInstanceId: claudeInstanceId, model: currentOpus },
            mode: "async",
            clientRequestId,
          }).pipe(
            Effect.flatMap((result) => {
              expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
              return decodeDelegateTaskResult(result.structuredContent);
            }),
            Effect.orDie,
            Effect.tap((started) => childRunCompleted(localChild(started.childThreadId))),
            Effect.map((started) => started.dispatch?.effort ?? null),
          );
        const delegateLinkedSolMedium = callServedTool("delegate_task", {
          task: "Report from the linked environment.",
          target: {
            environmentId: peerEnvironmentId,
            projectId: "project:peer",
            model: solModel,
            options: [reasoningEffort("medium")],
          },
          mode: "async",
        }).pipe(
          Effect.map((result) => {
            expect(result.isError).toBe(true);
            return JSON.parse((result.content[0] as { readonly text: string }).text).message;
          }),
          Effect.orDie,
        );

        yield* fixture.writePolicy();
        expect(yield* delegateOpus("live")).toEqual(effort("high"));
        // The linked path reads the same file, so Sol medium is refused before any launch there.
        expect(yield* delegateLinkedSolMedium).toBe(
          'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass target.options.reasoningEffort: "ultra".',
        );
        expect(forwarded).toEqual(["orchestrator_capabilities"]);
        yield* fixture.writePolicy((raw) => editRow(raw, currentOpus, { defaultEffort: "xhigh" }));
        expect(yield* delegateOpus("edited")).toEqual(effort("xhigh"));
        expect(fixture.policyWarnings()).toEqual([]);

        yield* fixture.writePolicy((raw) => editRow(raw, currentOpus, { effortOption: "efort" }));
        expect(yield* delegateOpus("invalid")).toBeNull();
        expect(yield* delegateOpus("still-invalid")).toBeNull();
        // With the file invalid, the linked call reads nothing there and goes on to launch.
        expect(yield* delegateLinkedSolMedium).toBe("The fake peer runs no t3_thread_launch.");
        expect(forwarded).toEqual(["orchestrator_capabilities", "t3_thread_launch"]);
        expect(fixture.policyWarnings()).toHaveLength(1);
      }).pipe(Effect.provide(layerTest));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { label: "distinct", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "long", result: longFollowupResult, latestSummary: longFollowupResult },
  ])("reports $label child results", ({ result, latestSummary }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerOrchestration = Layer.merge(
        layerOrchestrator,
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const service = yield* ThreadManagementService.ThreadManagementService;
            return ThreadManagementService.ThreadManagementService.of({
              ...service,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                  Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
                ),
            });
          }),
        ).pipe(
          Layer.provide(
            ThreadManagementService.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          ),
        ),
      );
      const layerTest = layerToolkitTest(
        layerOrchestration,
        CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript).pipe(
          Layer.provide(McpProviderSessions.layer),
        ),
        [
          makeProviderSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: codexModel,
          }),
        ],
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          clientRequestId: "delegated-child-replay-queued-1",
        });
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const recordReadCountBefore = threadRecordReads.length;
        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(
          threadRecordReads
            .slice(recordReadCountBefore)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: latestSummary,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The orchestrator's restart-continuation guard still reads its own records.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: result === "😀" ? 1 : 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
          ...(result === "😀" ? { maxCharsPerItem: 1 } : {}),
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          expect(read.structuredContent).toEqual(parentlessRead.structuredContent);
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
