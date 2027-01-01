// oxlint-disable effecttsgo/node-builtin-import -- Junction and machine-bound budget fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkedSender,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import { workloadKey } from "../../../../../../scripts/lib/workload-memory.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../../../config.ts";
import { UntrustedRepoPath } from "../../../security/untrustedPath.ts";
import * as DispatchPolicy from "../../../orchestration-v2/DispatchPolicy.ts";
import {
  editRow,
  layerPolicyFile,
  makePolicyWriter,
} from "../../../../testkit/DispatchPolicyFixture.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { checkPrompt } from "../../../peer/automaticDelegation.ts";
import {
  CheckCapacity,
  checkCapacityLayer,
  InspectTest,
  inspectTestLayer,
  type TestInspector,
  WindowsCommitAvailableBytes,
} from "../../../peer/checkCapacity.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly capacity?: boolean;
  readonly inspectTest?: TestInspector;
  readonly inspectLayer?: Layer.Layer<never>;
  readonly senderThread?: OrchestrationV2LinkedSender;
  readonly policyPath?: string;
  readonly logger?: Logger.Logger<unknown, void>;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly sources?: readonly UsageLimitSourceSnapshot[];
  readonly defaultProjectScripts?: ReadonlyArray<
    import("@t3tools/contracts/project").ProjectScript
  >;
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideThreadEnvMode?: "local" | "worktree";
  /** The environment's default model, for a project without its own, turned off in the model list. */
  readonly hiddenEnvironmentModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly onDeleteProject?: (projectId: ProjectId) => void;
  readonly importThread?: ThreadImportService.ThreadImportService["Service"]["importThread"];
  readonly untrustedRepoPath?: UntrustedRepoPath;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  const projectDefaultModel =
    input.overrideModel === undefined && input.hiddenEnvironmentModel === undefined
      ? modelSelection
      : null;
  const workspaceRoot = input.workspaceRoot ?? "/projects/client-target";

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-client-launch-",
    name: "mcp-project-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.hiddenEnvironmentModel === undefined
        ? {}
        : {
            defaultModelSelection: input.hiddenEnvironmentModel,
            providerModelPreferences: {
              [input.hiddenEnvironmentModel.instanceId]: {
                hiddenModels: [input.hiddenEnvironmentModel.model],
                modelOrder: [],
              },
            },
          }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.defaultProjectScripts === undefined
        ? {}
        : { defaultProjectScripts: [...input.defaultProjectScripts] }),
      ...(input.overrideModel === undefined && input.overrideThreadEnvMode === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                ...(input.overrideModel === undefined
                  ? {}
                  : { defaultModelSelection: input.overrideModel }),
                ...(input.overrideThreadEnvMode === undefined
                  ? {}
                  : { defaultThreadEnvMode: input.overrideThreadEnvMode }),
              },
            },
          }),
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:client-target"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "client-target",
          workspaceRoot,
          defaultModelSelection: projectDefaultModel,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }),
  );
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBase));

  const layerWrappedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        // A thread exists once a launch started it.
        getThreadShell: (threadId) => {
          if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
          const launch = input.launched.find((candidate) => candidate.threadId === threadId);
          return Effect.succeed(
            launch === undefined
              ? null
              : {
                  ...liveThreadShell(launch.threadId!),
                  projectId: launch.projectId,
                  modelSelection: launch.modelSelection ?? modelSelection,
                  deletedAt: null,
                },
          );
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
        launch: (launch) => {
          input.launched.push(launch);
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          const launchedThreadId = launch.threadId ?? ThreadId.make("thread:launched");
          return Effect.succeed({
            threadId: launchedThreadId,
            projection: {
              ...idleThreadProjection({
                ...liveThreadShell(launchedThreadId, {
                  runtimeMode: launch.runtimeMode,
                  interactionMode: launch.interactionMode,
                }),
                projectId: launch.projectId,
                title: launch.title,
                modelSelection: launch.modelSelection ?? modelSelection,
              }),
              runs:
                launch.initialMessage === undefined
                  ? []
                  : [
                      {
                        id: RunId.make(`run:${launchedThreadId}`),
                        threadId: launchedThreadId,
                        ordinal: 1,
                        providerInstanceId: modelSelection.instanceId,
                        modelSelection: launch.modelSelection ?? modelSelection,
                        providerThreadId: null,
                        userMessageId: launch.initialMessage.messageId!,
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "starting",
                        requestedAt: DateTime.makeUnsafe(0),
                        startedAt: null,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    ],
            },
            resumed: false,
          });
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedProjects = Layer.effect(
    Project.ProjectService,
    Effect.map(Project.ProjectService, (real) =>
      Project.ProjectService.of({
        ...real,
        workspaceScanDirectory: Effect.succeed,
        ...(input.onDeleteProject === undefined
          ? {}
          : {
              delete: (deleteInput) =>
                Effect.sync(() => {
                  input.onDeleteProject!(deleteInput.projectId);
                }).pipe(Effect.andThen(real.delete(deleteInput))),
            }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedManagedFolders = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(input.isScratchProject?.(id) ?? false),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedImport =
    input.importThread === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadImportService.ThreadImportService,
          Effect.map(ThreadImportService.ThreadImportService, (real) =>
            ThreadImportService.ThreadImportService.of({
              ...real,
              importThread: input.importThread!,
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerDependencies = Layer.mergeAll(
    layerSupport,
    Layer.succeed(CheckCapacity, Effect.succeed(input.capacity ?? false)),
    input.inspectLayer
      ? input.inspectLayer
      : input.inspectTest
        ? Layer.succeed(InspectTest, input.inspectTest)
        : Layer.empty,
    ProviderRegistryMock.layer(input.providers ?? []),
    input.sources === undefined
      ? Layer.empty
      : Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed(input.sources),
          streamChanges: Stream.empty,
          refresh: Effect.void,
          consumeResetCredit: () => Effect.die("No quota resets expected"),
        }),
    layerWrappedThreads,
    layerWrappedLaunch,
    layerWrappedProjects,
    layerWrappedManagedFolders,
    layerWrappedImport,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              ...(input.senderThread === undefined ? {} : { senderThread: input.senderThread }),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    input.untrustedRepoPath === undefined
      ? Layer.empty
      : ServerConfig.layerTest(
          process.cwd(),
          { prefix: "t3-client-untrusted-" },
          { untrustedRepoPath: input.untrustedRepoPath },
        ).pipe(Layer.provide(NodeServices.layer)),
  ).pipe(
    Layer.merge(
      input.policyPath === undefined
        ? DispatchPolicy.layerUncheckedForTest
        : layerPolicyFile(input.policyPath),
    ),
    Layer.provideMerge(
      input.logger === undefined
        ? Layer.empty
        : Logger.layer([input.logger], { mergeWithExisting: false }),
    ),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit
        .handle(name, params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(built));
    return { projectId, modelSelection, built, call };
  });
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { projectId, modelSelection, call } = yield* clientLaunchHarness({
              runtimeModeCeiling,
              defaultRuntimeMode,
              launched,
              ...(overrideModel === undefined ? {} : { overrideModel }),
              ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
              ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
            });
            const result = yield* call(
              "t3_thread_launch",
              targeted === false ? input : { ...input, projectId },
            );
            return { result: result.at(-1)?.result, launched, projectId, modelSelection };
          }),
        );
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Pi offers no Auto; a mode a provider lacks would run as Supervised.
      const pi = ProviderInstanceId.make("pi");
      const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers: [
            {
              instanceId: pi,
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            },
          ],
        });
        const result = yield* call("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        });
        return { result: result.at(-1)?.result, launched };
      });

      const inherited = yield* launchPi();
      expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const requested = yield* launchPi("auto");
      expect(requested.result).toMatchObject({ code: "invalid_request" });
      expect(requested.launched).toHaveLength(0);

      const offered = yield* launchPi("approval-required");
      expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const url = "https://github.com/Acme/App/pull/42";
      for (const pullRequests of [false, true]) {
        const { projectId, modelSelection, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          pullRequests,
        });
        const launch = (reviewPullRequest: string) =>
          call("t3_thread_launch", {
            projectId,
            modelSelection,
            title: "Review",
            reviewPullRequest,
          });
        if (!pullRequests) {
          expect((yield* launch(url)).at(-1)?.result).toMatchObject({ code: "capability_denied" });
          continue;
        }
        expect(
          (yield* launch("https://github.com/Acme/App/issues/42")).at(-1)?.result,
        ).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(0);
        yield* launch(url);
        expect(launched[0]?.reviewPullRequest).toEqual({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url,
        });
      }
    }),
  ),
);

it.effect("a launch refusing a sent attachment says how to prepare a fresh upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        modelSelection,
        title: "Reuse",
        message: "Look at this",
        attachments: [
          {
            type: "image",
            id: "thread-source-c4d0134a-3f9e-4384-bcc1-74a09c5eadc7",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 68,
          },
        ],
      });

      expect(launched).toHaveLength(0);
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_attachment_prepare_upload"),
      });
    }),
  ),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(ThreadId.make("thread:bot"), {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot"),
          }),
          projectId: ProjectId.make("project:client-target"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          toolOverrides,
        },
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Worker",
        modelSelection,
        message: "Fix the bug",
      });

      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
      // T3 can wake a thread, so only callers outside one are told to wait.
      expect(result.at(-1)?.result).toMatchObject({ runId: expect.any(String) });
      expect(result.at(-1)?.result).not.toHaveProperty("next");
    }),
  ),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const configuredFast: ServerProvider["models"][number]["capabilities"] = {
        optionDescriptors: [
          {
            id: "serviceTier",
            label: "Service Tier",
            type: "select",
            options: [
              { id: "default", label: "Standard" },
              { id: "priority", label: "Fast", isDefault: true },
            ],
            currentValue: "priority",
          },
        ],
      };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          driver === "claudeAgent"
            ? {
                slug: "claude-opus",
                name: "Opus",
                aliases: ["opus"],
                isCustom: false,
                capabilities: null,
              }
            : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
        ],
        slashCommands: [],
        skills: [],
        // The project folder's own provider config adds a model the machine catalog lacks.
        workspaceSnapshots:
          driver === "codex"
            ? [
                {
                  cwd: "/projects/client-target",
                  checkedAt: "2026-01-01T00:00:00Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
                    {
                      slug: "folder-local",
                      name: "Local",
                      isCustom: false,
                      capabilities: configuredFast,
                    },
                  ],
                },
              ]
            : [],
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
        linked: true,
        overrideModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      const launchWith = (instanceId: string, model: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      for (const [instanceId, model] of [
        ["claudeAgent", "claude-unadvertised"],
        ["codex", "opus"],
      ] as const) {
        expect(yield* launchWith(instanceId, model)).toMatchObject({
          code: "model_unavailable",
          message: expect.stringContaining(
            `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
          ),
        });
      }
      expect(launched).toHaveLength(0);

      expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "Opus" },
      });
      expect(yield* launchWith("codex", "folder-local")).toMatchObject({
        modelSelection: {
          instanceId: "codex",
          model: "folder-local",
          // Nobody chose the Fast tier that the user's Codex config sets.
          options: [{ id: "serviceTier", value: "default" }],
        },
      });
      const byDefault = yield* call("t3_thread_launch", { title: "Fix", projectId });
      expect(byDefault.at(-1)?.result).toMatchObject({
        modelSelection: { model: "gpt-5.4", options: [{ id: "serviceTier", value: "default" }] },
      });
      expect(launched).toHaveLength(3);
    }),
  ),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agent = ProviderInstanceId.make("acp-agent");
      const effort = { id: "effort", value: "high" };
      const yolo = { id: "_t3/session-mode", value: "yolo" };
      const launchAs = (
        runtimeModeCeiling: "approval-required" | "full-access",
        options?: ModelSelection["options"],
      ) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling,
            launched,
            fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
            providers: [
              {
                instanceId: agent,
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
                installed: true,
                status: "ready",
                version: null,
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00Z",
                models: [
                  {
                    slug: "default",
                    name: "Default",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "_t3/session-mode",
                          label: "Mode",
                          type: "select",
                          options: [
                            { id: "default", label: "Default" },
                            { id: "yolo", label: "YOLO" },
                          ],
                          currentValue: "default",
                        },
                        {
                          id: "effort",
                          label: "Effort",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          });
          const result = yield* call("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          }).pipe(Effect.map((collected) => collected.at(-1)?.result));
          return { result, launched };
        });

      const supervised = yield* launchAs("approval-required", [yolo]);
      expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(supervised.launched).toHaveLength(0);

      const saved = yield* launchAs("approval-required");
      expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

      const fullAccess = yield* launchAs("full-access", [yolo]);
      expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
    }),
  ),
);

it.live("a linked check revalidates the exact test, dependencies and budget before launch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-linked-check-" }),
    );
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const open = (
      linked = true,
      runtimeModeCeiling: RuntimeMode = "full-access",
      capacity = true,
    ) => clientLaunchHarness({ runtimeModeCeiling, linked, launched, workspaceRoot, capacity });
    const peer = yield* open();
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(peer.built));
    const run = (args: string[]) =>
      git.execute({ operation: "test.setupRepo", cwd: workspaceRoot, args });
    const testFile = "apps/server/src/example.test.ts";
    const tracked = path.join(workspaceRoot, testFile);
    const lockBody = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n";
    const checkoutLock = `lockfileVersion: '9.0'\n---\n${lockBody}`;
    yield* fs.makeDirectory(path.dirname(tracked), { recursive: true });
    yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "/.t3/\n/node_modules/\n");
    yield* fs.writeFileString(path.join(workspaceRoot, "pnpm-lock.yaml"), checkoutLock);
    yield* fs.writeFileString(tracked, "export {};");
    yield* run(["init", "-b", "main"]);
    yield* run(["add", "--", testFile, ".gitignore", "pnpm-lock.yaml"]);
    yield* run([
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-m",
      "init",
    ]);
    const revision = (yield* run(["rev-parse", "HEAD"])).stdout.trim();
    const lookup = { kind: "references" as const, symbol: "readTask", commit: revision };
    const missing = {
      kind: "test" as const,
      file: "apps/server/src/absent.test.ts",
      commit: revision,
    };
    const test = { ...missing, file: testFile };
    const inspect = (repositoryCheck?: typeof lookup | typeof missing, client = peer) =>
      client
        .call("t3_project_list", {
          checkProjectId: peer.projectId,
          ...(repositoryCheck ? { repositoryCheck } : {}),
        })
        .pipe(Effect.map((events) => events.at(-1)?.result));
    expect(yield* inspect()).toMatchObject({ readyCheck: null });
    expect(yield* inspect(missing)).toMatchObject({ readyCheck: null });
    expect(yield* inspect(test)).toMatchObject({ readyCheck: null });
    expect(yield* inspect(lookup)).toMatchObject({ readyCheck: lookup });
    let sequence = 0;
    const check = (
      client: typeof peer,
      checkRevision: typeof lookup | typeof missing | string = lookup,
      strategy: { type: "root"; branch?: string } | { type: "worktree"; baseRef: string } = {
        type: "root",
      },
      message?: string,
      requestId: string | null = `check-${++sequence}`,
    ) => {
      const prompt = checkPrompt(typeof checkRevision === "string" ? lookup : checkRevision);
      return client
        .call("t3_thread_launch", {
          ...(requestId !== null && { clientRequestId: requestId }),
          projectId: peer.projectId,
          title: prompt.title,
          message: message ?? taskPrompt(prompt),
          checkRevision,
          delegatedFrom: { environmentId, threadId: ThreadId.make("parent"), title: "Parent" },
          workspaceStrategy: strategy,
        })
        .pipe(Effect.map((events) => events.at(-1)?.result));
    };
    const refused = { code: "invalid_request" };
    expect(yield* check(peer, lookup, { type: "root" }, undefined, null)).toMatchObject(refused);
    expect(yield* check(yield* open(false))).toMatchObject(refused);
    expect(yield* check(yield* open(true, "auto-accept-edits"))).toMatchObject(refused);
    expect(yield* check(yield* open(true, "full-access", false))).toMatchObject(refused);
    expect(yield* check(peer, lookup, { type: "worktree", baseRef: "main" })).toMatchObject(
      refused,
    );
    expect(yield* check(peer, lookup, { type: "root", branch: "another" })).toMatchObject(refused);
    expect(yield* check(peer, revision)).toMatchObject(refused);
    expect(yield* check(peer, { ...lookup, commit: "0".repeat(40) })).toMatchObject(refused);
    expect(yield* check(peer, lookup, { type: "root" }, "different task")).toMatchObject(refused);
    expect(yield* check(peer, missing)).toMatchObject(refused);
    expect(yield* check(peer, test)).toMatchObject(refused);
    yield* fs.writeFileString(tracked, "// dirty");
    expect(yield* inspect(lookup)).toMatchObject({ readyCheck: null });
    expect(yield* check(peer)).toMatchObject(refused);
    expect(launched).toHaveLength(0);
    yield* fs.writeFileString(tracked, "export {};");
    yield* check(peer);
    expect(launched).toHaveLength(1);

    const liveResources = Layer.succeed(HostResources.HostResources, {
      read: Effect.map(DateTime.now, (now) => ({
        sampledAt: DateTime.toEpochMillis(now),
        cpuCount: 4,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
        cpuUtilization: 0.2,
      })),
      pressure: Stream.empty,
      readPressure: Effect.succeed({
        memory: "none" as const,
        cpu: "none" as const,
        disk: "none" as const,
        io: "none" as const,
        diskFreeBytes: null,
        heaviestAgents: [],
      }),
    });
    const platform = yield* HostProcess.Platform;
    const worker = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      linked: true,
      launched,
      workspaceRoot,
      capacity: true,
      inspectLayer: inspectTestLayer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(liveResources),
        Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
      ),
    });
    expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
    yield* fs.makeDirectory(path.join(workspaceRoot, "node_modules", "vite-plus", "bin"), {
      recursive: true,
    });
    yield* fs.makeDirectory(path.join(workspaceRoot, "node_modules", ".pnpm"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(workspaceRoot, "node_modules", "vite-plus", "bin", "vp"),
      "export {};",
    );
    yield* fs.writeFileString(
      path.join(workspaceRoot, "node_modules", ".pnpm", "lock.yaml"),
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      stale: '1.0.0'\n",
    );
    const lockDigest = yield* Effect.promise(async () =>
      Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(checkoutLock))).toString("hex"),
    );
    const writeModules = (overrides: Record<string, unknown> = {}) =>
      fs.writeFileString(
        path.join(workspaceRoot, "node_modules", ".modules.yaml"),
        JSON.stringify({
          virtualStoreDir: path.join(workspaceRoot, "node_modules", ".pnpm"),
          nodeLinker: "isolated",
          pendingBuilds: [],
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          ...overrides,
        }),
      );
    const writeState = (lockfile = lockDigest.slice(0, 32)) =>
      fs.writeFileString(
        path.join(workspaceRoot, "node_modules", ".pnpm-workspace-state-v1.json"),
        JSON.stringify({ filteredInstall: false, validation: { lockfile } }),
      );
    yield* writeState();
    yield* writeModules();
    const key = workloadKey("vitest", [testFile, "--maxWorkers=1"], workspaceRoot);
    yield* fs.makeDirectory(path.join(workspaceRoot, ".t3"), { recursive: true });
    const writeBudget = (
      hold: boolean,
      samples: Record<string, Array<{ privateMiB: number; commitMiB: number }>>,
    ) =>
      fs.writeFileString(
        path.join(workspaceRoot, ".t3/workload-budgets.json"),
        JSON.stringify({ machine: NodeOS.hostname(), hold, pressure: false, samples }),
      );
    const okSamples = { [key + "/1"]: [{ privateMiB: 100, commitMiB: 100 }] };
    yield* writeBudget(false, okSamples);
    // Stale installed lockfile must refuse readiness.
    expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
    yield* fs.writeFileString(
      path.join(workspaceRoot, "node_modules", ".pnpm", "lock.yaml"),
      lockBody,
    );
    if (platform !== "win32") {
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
    } else {
      // Incomplete install (pending builds) and mismatched state/receipt must refuse readiness.
      yield* writeModules({ pendingBuilds: ["esbuild@0.28.2"] });
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
      yield* writeModules();
      yield* writeState("0".repeat(32));
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
      yield* writeState();
      yield* fs.writeFileString(
        path.join(workspaceRoot, "node_modules", ".jeongu-dependencies.json"),
        JSON.stringify({ checkout: workspaceRoot, lock: "0".repeat(64), tree: "0".repeat(64) }),
      );
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
      yield* fs.remove(path.join(workspaceRoot, "node_modules", ".jeongu-dependencies.json"));
      // Missing or unmeasured workload profile must refuse readiness.
      yield* writeBudget(false, {});
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
      yield* fs.remove(path.join(workspaceRoot, ".t3/workload-budgets.json"));
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: null });
      yield* writeBudget(false, okSamples);
      expect(yield* inspect(test, worker)).toMatchObject({ readyCheck: test });
      yield* writeBudget(true, okSamples);
      expect(yield* check(worker, test)).toMatchObject(refused);
      yield* writeBudget(false, { [key + "/1"]: [{ privateMiB: 99999, commitMiB: 100 }] });
      expect(yield* check(worker, test)).toMatchObject(refused);
      expect(launched).toHaveLength(1);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("CheckCapacity enforces 4 GiB physical RAM and 5 GiB Windows commit floors", () =>
  Effect.gen(function* () {
    const GiB = 1024 ** 3;
    const probe = (input: {
      readonly availableMemoryBytes: number;
      readonly commitBytes?: number | null;
      readonly platform?: NodeJS.Platform;
      readonly ageMs?: number;
      readonly cpuUtilization?: number | null;
      readonly pressure?: Partial<{
        readonly memory: "none" | "elevated" | "severe";
        readonly cpu: "none" | "elevated" | "severe";
        readonly disk: "none" | "elevated" | "severe";
        readonly io: "none" | "elevated" | "severe";
      }>;
    }) => {
      const resources = Layer.succeed(HostResources.HostResources, {
        read: Effect.map(DateTime.now, (now) => ({
          sampledAt: DateTime.toEpochMillis(now) - (input.ageMs ?? 0),
          cpuCount: 4,
          totalMemoryBytes: 16 * GiB,
          availableMemoryBytes: input.availableMemoryBytes,
          cpuUtilization: input.cpuUtilization === undefined ? 0.2 : input.cpuUtilization,
        })),
        pressure: Stream.empty,
        readPressure: Effect.succeed({
          memory: input.pressure?.memory ?? "none",
          cpu: input.pressure?.cpu ?? "none",
          disk: input.pressure?.disk ?? "none",
          io: input.pressure?.io ?? "none",
          diskFreeBytes: null,
          heaviestAgents: [],
        }),
      });
      const layer = checkCapacityLayer.pipe(
        Layer.provide(resources),
        Layer.provide(Layer.succeed(HostProcess.Platform, input.platform ?? "win32")),
        Layer.provide(
          Layer.succeed(
            WindowsCommitAvailableBytes,
            Effect.succeed(input.commitBytes === undefined ? 5 * GiB : input.commitBytes),
          ),
        ),
      );
      return Effect.flatten(CheckCapacity).pipe(Effect.provide(layer));
    };

    expect(yield* probe({ availableMemoryBytes: 4 * GiB, commitBytes: 5 * GiB })).toBe(true);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB - 1, commitBytes: 5 * GiB })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, commitBytes: 5 * GiB - 1 })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, commitBytes: null })).toBe(false);
    expect(
      yield* probe({ availableMemoryBytes: 4 * GiB, commitBytes: null, platform: "linux" }),
    ).toBe(true);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, ageMs: 15_001 })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, ageMs: -1 })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, cpuUtilization: 0.9 })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, cpuUtilization: null })).toBe(false);
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, pressure: { memory: "elevated" } })).toBe(
      false,
    );
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, pressure: { cpu: "elevated" } })).toBe(
      false,
    );
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, pressure: { disk: "elevated" } })).toBe(
      false,
    );
    expect(yield* probe({ availableMemoryBytes: 4 * GiB, pressure: { io: "elevated" } })).toBe(
      false,
    );
  }),
);

it.effect("a fresh linked delegation checks live model quotas but an accepted launch replays", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers = [...makePolicyProviders()];
      const base = providers[0]!;
      const { instanceId, checkedAt } = base;
      const window = { id: "monthly", label: "Budget", kind: "weekly" as const, usedPercent: 100 };
      const account = {
        id: "q",
        label: "Quota",
        providerInstanceId: instanceId,
        windows: [window],
      };
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        providers,
        launched,
        sources: [
          {
            id: UsageLimitSourceId.make("http"),
            kind: "http",
            label: "HTTP",
            checkedAt,
            accounts: [],
            quotaAccounts: [account],
          },
        ],
      });
      const launch = (clientRequestId: string, model = "sol") =>
        call("t3_thread_launch", {
          projectId,
          clientRequestId,
          title: "Check",
          delegatedFrom: { environmentId, threadId: ThreadId.make("parent"), title: "Parent" },
          modelSelection: { instanceId, model },
        }).pipe(Effect.map((events) => events.at(-1)?.result));
      const refusal = { code: "provider_unavailable", message: "codex (sol) quota out." };
      expect(yield* launch("http")).toMatchObject(refusal);
      const windows = [{ ...window, modelIds: ["gpt-6.2-sol"] }];
      providers[0] = { ...base, usageLimits: { checkedAt, windows } };
      expect(yield* launch("native")).toMatchObject(refusal);
      expect(launched).toHaveLength(0);
      const sibling = "gpt-6.3-astra";
      const accepted = yield* launch("once", sibling);
      expect(accepted).toMatchObject({ modelSelection: { instanceId, model: sibling } });
      providers[0] = { ...base, usageLimits: { checkedAt, windows: [window] } };
      expect(yield* launch("fresh", sibling)).toMatchObject({ code: "provider_unavailable" });
      expect(launched).toHaveLength(1);
      expect(yield* launch("once", sibling)).toEqual(accepted);
      expect(launched[1]?.threadId).toBe(launched[0]?.threadId);
    }),
  ),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const launch = (clientRequestId: string | undefined) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        });

      const first = (yield* launch("fix-1")).at(-1)?.result;
      const retried = (yield* launch("fix-1")).at(-1)?.result;
      const { threadId, runId, next } = first as Record<string, string>;
      // No thread hears that the run ended, so a retry that recovers a lost reply says how to wait too.
      expect(next).toContain(JSON.stringify({ threadId, runId, untilDelegatedWorkSettled: true }));
      expect(retried).toEqual(first);
      yield* launch("fix-2");
      yield* launch(undefined);
      yield* launch(undefined);
      const ids = launched.map((input) => [input.commandId, input.threadId]);
      // The same key sends the same command and thread ids, which the launch
      // service replays instead of starting a second thread.
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
      expect(ids[2]).not.toEqual(ids[0]);
      // Without a key every launch is new.
      expect(ids[3]).not.toEqual(ids[4]);

      const idle = (yield* call("t3_thread_launch", { title: "Idle", projectId })).at(-1)?.result;
      expect(idle).not.toHaveProperty("next");
    }),
  ),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        workspaceStrategy: { type: "existing_worktree", worktreePath },
      });

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imported = yield* call("t3_thread_import", {
      source: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("thread-there"),
        handoffId: "handoff-alias",
      },
      projectId,
      title: "Moved",
      modelSelection,
      messages: [],
      worktreePath: alias,
    });
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
          workspaceStrategy.type !== "worktree"
            ? Effect.void
            : workspaceStrategy.baseRef === "t3/renamed"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: "Client target",
                    workspaceRoot: "/projects/client-target",
                    baseRef: workspaceStrategy.baseRef,
                  }),
                )
              : workspaceStrategy.branch === "feature/taken"
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBranchExistsError({
                      projectId,
                      projectTitle: "Client target",
                      branch: workspaceStrategy.branch,
                    }),
                  )
                : Effect.void,
      });
      const launchFrom = (baseRef: string, branch?: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        });

      const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
        ),
      });
      expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
      });
      expect(launched).toHaveLength(0);

      expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        });
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const result = (yield* call("t3_thread_launch", { title: "Fix", projectId })).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(driver === "claudeAgent"
          ? {
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fallbackModel,
        providers,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Fallback",
      });
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: fallbackModel,
      });
      expect(launched[0]?.modelSelection).toEqual(fallbackModel);
    }),
  ),
);

it.effect("a client's launch passes over a hidden environment default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        hiddenEnvironmentModel: { instanceId, model: "claude-opus" },
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: ["claude-opus", "claude-sonnet"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
          },
        ],
      });
      yield* call("t3_thread_launch", { projectId, title: "Hidden default" });
      expect(launched[0]?.modelSelection).toEqual({ instanceId, model: "claude-sonnet" });
    }),
  ),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const deleted: Array<ProjectId> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        isScratchProject: (id) => id === ProjectId.make("project:client-target"),
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });

      const refused = yield* call("t3_project_delete", { projectId, force: true });

      expect(deleted).toEqual([]);
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/scratch|no project/i),
      });
    }),
  ),
);

it.effect("a project read reports the workspace and automatic pull saved in Settings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        defaultThreadEnvMode: "local",
        overrideThreadEnvMode: "worktree",
        defaultAutoPull: true,
        launched: [],
      });

      const result = yield* call("t3_project_read", { projectId });

      expect(result.at(-1)?.result).toMatchObject({
        id: projectId,
        defaultThreadEnvMode: "worktree",
        autoPull: true,
      });
    }),
  ),
);

const policySelectOption = (
  id: string,
  values: ReadonlyArray<string>,
  role?: "reasoning" | "mode",
): ProviderOptionDescriptor => ({
  id,
  label: id,
  type: "select",
  options: values.map((value) => ({ id: value, label: value })),
  ...(role === undefined ? {} : { role }),
});

const policyDescribedModel = (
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

const makePolicyProviders = (
  overrides: {
    readonly codexExhausted?: boolean;
    readonly claudeExhausted?: boolean;
    readonly solEfforts?: ReadonlyArray<string>;
    readonly opusOptions?: ReadonlyArray<ProviderOptionDescriptor>;
    readonly workspaceRoot?: string;
  } = {},
): ReadonlyArray<ServerProvider> => {
  const codexEfforts = policySelectOption("reasoningEffort", [
    "low",
    "medium",
    "high",
    "ultra",
    "persistent",
  ]);
  const solEfforts = policySelectOption(
    "reasoningEffort",
    overrides.solEfforts ?? ["low", "medium", "high", "ultra"],
  );
  const serviceTier = policySelectOption("serviceTier", ["default", "fast"]);
  const claudeOptions = [
    policySelectOption("effort", ["low", "medium", "high", "xhigh", "max"]),
    { id: "fastMode", label: "Fast mode", type: "boolean" as const },
  ];
  const geminiOptions = [
    policySelectOption("thought_level", ["medium", "high", "xhigh"], "reasoning"),
    { id: "grounding", label: "Grounding", type: "boolean" as const },
  ];
  const workspaceModelsCodex = [
    policyDescribedModel("gpt-6.2-sol", [solEfforts, serviceTier], ["sol"]),
    policyDescribedModel("gpt-6.2-astra", [codexEfforts, serviceTier]),
    policyDescribedModel("gpt-6.3-astra", [codexEfforts, serviceTier]),
  ];
  const workspaceModelsClaude = [
    policyDescribedModel("claude-opus-5-5", overrides.opusOptions ?? claudeOptions, ["opus"]),
    policyDescribedModel("claude-fable-5-2", claudeOptions),
  ];
  return [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        policyDescribedModel("gpt-6.2-sol", [solEfforts, serviceTier]),
        policyDescribedModel("gpt-6.2-astra", [codexEfforts, serviceTier]),
        policyDescribedModel("gpt-6.3-astra", [codexEfforts, serviceTier]),
      ],
      slashCommands: [],
      skills: [],
      workspaceSnapshots: [
        {
          cwd: overrides.workspaceRoot ?? "/projects/client-target",
          checkedAt: "2026-01-01T00:00:00Z",
          slashCommands: [],
          skills: [],
          models: workspaceModelsCodex,
        },
      ],
      ...(overrides.codexExhausted
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "primary", kind: "session", label: "Primary", usedPercent: 100 }],
            },
          }
        : {}),
    },
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        policyDescribedModel("claude-opus-5-5", overrides.opusOptions ?? claudeOptions),
        policyDescribedModel("claude-fable-5-2", claudeOptions),
      ],
      slashCommands: [],
      skills: [],
      workspaceSnapshots: [
        {
          cwd: overrides.workspaceRoot ?? "/projects/client-target",
          checkedAt: "2026-01-01T00:00:00Z",
          slashCommands: [],
          skills: [],
          models: workspaceModelsClaude,
        },
      ],
      ...(overrides.claudeExhausted
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    },
    {
      instanceId: ProviderInstanceId.make("antigravity_jk10"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [policyDescribedModel("gemini-4-neon", geminiOptions)],
      slashCommands: [],
      skills: [],
    },
  ];
};

const writeUnit2Policy = (
  policyPath: string,
  edit: (raw: { models: Record<string, Record<string, unknown>> }) => void = () => {},
) =>
  makePolicyWriter(policyPath)((raw) => {
    editRow(raw, "gpt-6.3-astra", {
      providerDriver: "codex",
      effortOption: "reasoningEffort",
      defaultEffort: null,
      requireExplicitEffort: true,
      allowedEfforts: ["high", "ultra"],
      tier: "1-2",
    });
    editRow(raw, "gemini-4-neon", {
      providerDriver: "antigravity",
      effortOption: "thought_level",
      defaultEffort: "high",
      allowedEfforts: ["medium", "high", "xhigh"],
      tier: "1-3",
    });
    edit(raw);
  });

const makeCallerThread = (
  modelSelection: ModelSelection,
  extra: Partial<OrchestrationV2ThreadShell> = {},
) =>
  ({
    id: ThreadId.make("thread:caller"),
    projectId: ProjectId.make("project:client-target"),
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    providerInstanceId: modelSelection.instanceId,
    activeRunId: "run:caller",
    archivedAt: null,
    deletedAt: null,
    ...extra,
  }) as unknown as OrchestrationV2ThreadShell;

it.effect(
  "t3_thread_launch enforces DispatchPolicy on explicit, inherited, alias, and options:[] launches before worktree checks",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-policy-" });
      const policyPath = path.join(dir, "orchestration-policy.json");
      yield* writeUnit2Policy(policyPath);

      const runLaunch = (
        params: Record<string, unknown>,
        harnessOverrides: {
          readonly callerThread?: OrchestrationV2ThreadShell;
          readonly overrideModel?: ModelSelection;
          readonly providers?: ReadonlyArray<ServerProvider>;
          readonly linked?: boolean;
          readonly senderThread?: OrchestrationV2LinkedSender;
          readonly logger?: Logger.Logger<unknown, void>;
        } = {},
      ) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          let worktreeChecks = 0;
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling: "full-access",
            launched,
            policyPath,
            providers: harnessOverrides.providers ?? makePolicyProviders(),
            checkWorktreeBase: () =>
              Effect.sync(() => {
                worktreeChecks += 1;
              }),
            ...harnessOverrides,
          });
          const result = (yield* call("t3_thread_launch", {
            title: "Policy launch",
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
            ...params,
          } as never)).at(-1)?.result;
          return { result, launched, worktreeChecks };
        });

      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claudeAgent");
      const agy = ProviderInstanceId.make("antigravity_jk10");

      // Sol omitted fills ultra and keeps serviceTier.
      const solOmitted = yield* runLaunch({
        modelSelection: {
          instanceId: codex,
          model: "gpt-6.2-sol",
          options: [{ id: "serviceTier", value: "fast" }],
        },
      });
      expect(solOmitted.launched).toHaveLength(1);
      expect(solOmitted.worktreeChecks).toBe(1);
      expect(solOmitted.launched[0]?.modelSelection.options).toEqual([
        { id: "serviceTier", value: "fast" },
        { id: "reasoningEffort", value: "ultra" },
      ]);

      // Sol options: [] fills ultra.
      const solEmptyOptions = yield* runLaunch({
        modelSelection: { instanceId: codex, model: "gpt-6.2-sol", options: [] },
      });
      expect(solEmptyOptions.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "ultra" },
      ]);

      // Sol explicit medium is refused BEFORE checkWorktreeBase with modelSelection.options wording.
      const solMedium = yield* runLaunch({
        modelSelection: {
          instanceId: codex,
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
      });
      expect(solMedium.result).toMatchObject({
        code: "invalid_request",
        message:
          'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass modelSelection.options with { id: "reasoningEffort", value: "ultra" }.',
      });
      expect(solMedium.worktreeChecks).toBe(0);
      expect(solMedium.launched).toHaveLength(0);

      // Sol inherited medium from active caller is refused before checkWorktreeBase.
      const solInheritedMedium = yield* runLaunch(
        {},
        {
          callerThread: makeCallerThread({
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          }),
        },
      );
      expect(solInheritedMedium.result).toMatchObject({ code: "invalid_request" });
      expect(solInheritedMedium.worktreeChecks).toBe(0);
      expect(solInheritedMedium.launched).toHaveLength(0);

      // Astra (6.3 and 6.2): omitted, explicit medium, un-opted-in persistent are refused before checkWorktreeBase.
      for (const astraSlug of ["gpt-6.3-astra", "gpt-6.2-astra"] as const) {
        for (const options of [
          undefined,
          [],
          [{ id: "reasoningEffort", value: "medium" }],
          [{ id: "reasoningEffort", value: "persistent" }],
        ]) {
          const refused = yield* runLaunch({
            modelSelection: {
              instanceId: codex,
              model: astraSlug,
              ...(options === undefined ? {} : { options }),
            },
          });
          expect(refused.result, `${astraSlug} ${JSON.stringify(options)}`).toMatchObject({
            code: "invalid_request",
          });
          expect(refused.worktreeChecks).toBe(0);
          expect(refused.launched).toHaveLength(0);
        }
        // Explicit high & ultra are accepted.
        for (const value of ["high", "ultra"] as const) {
          const accepted = yield* runLaunch({
            modelSelection: {
              instanceId: codex,
              model: astraSlug,
              options: [{ id: "reasoningEffort", value }],
            },
          });
          expect(accepted.launched).toHaveLength(1);
          expect(accepted.launched[0]?.modelSelection.options).toEqual([
            { id: "reasoningEffort", value },
          ]);
        }
      }

      // Astra inherited medium from active caller and unchanged primary projectDefaults are accepted.
      const astraCallerInherited = yield* runLaunch(
        {},
        {
          callerThread: makeCallerThread({
            instanceId: codex,
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "medium" }],
          }),
        },
      );
      expect(astraCallerInherited.launched).toHaveLength(1);
      expect(astraCallerInherited.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "medium" },
      ]);

      const astraPrimaryDefault = yield* runLaunch(
        {},
        {
          overrideModel: {
            instanceId: codex,
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      );
      expect(astraPrimaryDefault.launched).toHaveLength(1);
      expect(astraPrimaryDefault.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "medium" },
      ]);

      // Opted-in gpt-6.3-astra allows persistent; gpt-6.2-astra still refuses it.
      yield* writeUnit2Policy(policyPath, (raw) => {
        editRow(raw, "gpt-6.3-astra", { allowPersistent: true });
      });
      const astra63Persistent = yield* runLaunch({
        modelSelection: {
          instanceId: codex,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        },
      });
      expect(astra63Persistent.launched).toHaveLength(1);
      const astra62Persistent = yield* runLaunch({
        modelSelection: {
          instanceId: codex,
          model: "gpt-6.2-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        },
      });
      expect(astra62Persistent.result).toMatchObject({ code: "invalid_request" });
      expect(astra62Persistent.worktreeChecks).toBe(0);

      // gemini-4-neon, claude-opus-5-5, claude-fable-5-2 fill high and preserve non-effort options.
      const geminiFilled = yield* runLaunch({
        modelSelection: {
          instanceId: agy,
          model: "gemini-4-neon",
          options: [{ id: "grounding", value: true }],
        },
      });
      expect(geminiFilled.launched[0]?.modelSelection.options).toEqual([
        { id: "grounding", value: true },
        { id: "thought_level", value: "high" },
      ]);

      const opusFilled = yield* runLaunch({
        modelSelection: {
          instanceId: claude,
          model: "claude-opus-5-5",
          options: [{ id: "fastMode", value: true }],
        },
      });
      expect(opusFilled.launched[0]?.modelSelection.options).toEqual([
        { id: "fastMode", value: true },
        { id: "effort", value: "high" },
      ]);

      const fableFilled = yield* runLaunch({
        modelSelection: { instanceId: claude, model: "claude-fable-5-2", options: [] },
      });
      expect(fableFilled.launched[0]?.modelSelection.options).toEqual([
        { id: "effort", value: "high" },
      ]);

      // Workspace aliases ("sol", "opus") are held to their canonical policy rows.
      const solAliasFilled = yield* runLaunch({
        modelSelection: { instanceId: codex, model: "sol" },
      });
      expect(solAliasFilled.launched[0]?.modelSelection).toEqual({
        instanceId: codex,
        model: "sol",
        options: [{ id: "reasoningEffort", value: "ultra" }],
      });
      const opusAliasFilled = yield* runLaunch({
        modelSelection: { instanceId: claude, model: "opus" },
      });
      expect(opusAliasFilled.launched[0]?.modelSelection).toEqual({
        instanceId: claude,
        model: "opus",
        options: [{ id: "effort", value: "high" }],
      });

      // Unsupported default fill (canFill false on defaultEffort) logs warning and launches at provider default.
      const warnings: Array<string> = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn")
          warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
      });
      const opusUnsupported = yield* runLaunch(
        { modelSelection: { instanceId: claude, model: "claude-opus-5-5" } },
        {
          providers: makePolicyProviders({
            opusOptions: [policySelectOption("effort", ["low", "medium"])],
          }),
          logger,
        },
      );
      expect(opusUnsupported.launched).toHaveLength(1);
      expect(opusUnsupported.launched[0]?.modelSelection.options).toBeUndefined();
      expect(warnings.some((w) => w.includes('does not offer effort "high"'))).toBe(true);

      // Unsupported locked fill (canFill false on Sol) refuses before checkWorktreeBase.
      const solUnsupported = yield* runLaunch(
        { modelSelection: { instanceId: codex, model: "gpt-6.2-sol" } },
        { providers: makePolicyProviders({ solEfforts: ["low", "medium", "high"] }) },
      );
      expect(solUnsupported.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('cannot run at reasoningEffort "ultra"'),
      });
      expect(solUnsupported.worktreeChecks).toBe(0);
      expect(solUnsupported.launched).toHaveLength(0);

      // Unknown provider skips policy without crashing.
      const unknownProvider = yield* runLaunch({
        modelSelection: {
          instanceId: ProviderInstanceId.make("unknown-provider"),
          model: "gpt-6.2-sol",
        },
      });
      expect(unknownProvider.launched).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "t3_thread_launch fails closed on quota-switched Astra fallbacks and accepts valid ones",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-fallback-" });
      const policyPath = path.join(dir, "orchestration-policy.json");
      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claudeAgent");

      const launchWithFallback = (fallbackModel: ModelSelection, allowPersistent: boolean) =>
        Effect.gen(function* () {
          yield* writeUnit2Policy(policyPath, (raw) => {
            if (allowPersistent) editRow(raw, "gpt-6.3-astra", { allowPersistent: true });
          });
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          let worktreeChecks = 0;
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling: "full-access",
            launched,
            policyPath,
            overrideModel: { instanceId: claude, model: "claude-opus-5-5" },
            fallbackModel,
            providers: makePolicyProviders({ claudeExhausted: true }),
            checkWorktreeBase: () =>
              Effect.sync(() => {
                worktreeChecks += 1;
              }),
          });
          const result = (yield* call("t3_thread_launch", {
            title: "Fallback launch",
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
          })).at(-1)?.result;
          return { result, launched, worktreeChecks };
        });

      // Quota-switched Astra omitted, medium, and unapproved persistent are refused before worktree checks.
      for (const fallbackModel of [
        { instanceId: codex, model: "gpt-6.3-astra" },
        {
          instanceId: codex,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
        {
          instanceId: codex,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        },
      ] satisfies ReadonlyArray<ModelSelection>) {
        const refused = yield* launchWithFallback(fallbackModel, false);
        expect(refused.result, JSON.stringify(fallbackModel)).toMatchObject({
          code: "invalid_request",
        });
        expect(refused.worktreeChecks).toBe(0);
        expect(refused.launched).toHaveLength(0);
      }

      // Quota-switched Astra with valid high is accepted.
      const validHigh = yield* launchWithFallback(
        {
          instanceId: codex,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        false,
      );
      expect(validHigh.launched).toHaveLength(1);
      expect(validHigh.worktreeChecks).toBe(1);
      expect(validHigh.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "high" },
      ]);

      // Quota-switched gpt-6.3-astra with opted-in persistent is accepted.
      const validPersistent = yield* launchWithFallback(
        {
          instanceId: codex,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        },
        true,
      );
      expect(validPersistent.launched).toHaveLength(1);
      expect(validPersistent.worktreeChecks).toBe(1);
      expect(validPersistent.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "persistent" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "t3_thread_launch handles replay after policy edit, linked delegatedFrom, workflowRun anti-spoofing, and missing/invalid policy",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-guards-" });
      const policyPath = path.join(dir, "orchestration-policy.json");
      const codex = ProviderInstanceId.make("codex");
      const workflowRun = {
        environmentId: EnvironmentId.make("env:workflow"),
        runId: "wf-run-1",
        workflow: "release",
        step: "build",
      };
      const delegatedFrom = {
        environmentId: EnvironmentId.make("env:laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };

      // 1. Replay skips policy even after policy tightens.
      yield* writeUnit2Policy(policyPath);
      {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call: callTool } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          policyPath,
          providers: makePolicyProviders(),
        });
        const call = (clientRequestId: string) =>
          callTool("t3_thread_launch", {
            title: "Replay test",
            projectId,
            clientRequestId,
            modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
          }).pipe(Effect.map((c) => c.at(-1)?.result));
        const first = yield* call("retry-key-1");
        expect(first).toMatchObject({
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "ultra" }],
          },
        });
        yield* writeUnit2Policy(policyPath, (raw) => {
          editRow(raw, "gpt-6.2-sol", { defaultEffort: null, requireExplicitEffort: true });
          delete raw.models["gpt-6.2-sol"]!.lockedEffort;
        });
        const fresh = yield* call("fresh-key-2");
        expect(fresh).toMatchObject({ code: "invalid_request" });
        const replayed = yield* call("retry-key-1");
        expect(replayed).toMatchObject({
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "ultra" }],
          },
        });
      }

      // Reset policy to standard Unit 2 policy.
      yield* writeUnit2Policy(policyPath);

      const launchGuardCase = (input: {
        readonly linked?: boolean;
        readonly senderThread?: OrchestrationV2LinkedSender;
        readonly callerThread?: OrchestrationV2ThreadShell;
        readonly params: Record<string, unknown>;
        readonly customPolicyPath?: string;
        readonly logger?: Logger.Logger<unknown, void>;
      }) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling: "full-access",
            launched,
            policyPath: input.customPolicyPath ?? policyPath,
            providers: makePolicyProviders(),
            ...(input.linked === undefined ? {} : { linked: input.linked }),
            ...(input.senderThread === undefined ? {} : { senderThread: input.senderThread }),
            ...(input.callerThread === undefined ? {} : { callerThread: input.callerThread }),
            ...(input.logger === undefined ? {} : { logger: input.logger }),
          });
          const result = (yield* call("t3_thread_launch", {
            title: "Guard check",
            projectId,
            ...input.params,
          } as never)).at(-1)?.result;
          return { result, launched };
        });

      // 2. Linked delegatedFrom enforces with genuineInheritance: false.
      const linkedDelegatedAstra = yield* launchGuardCase({
        linked: true,
        params: {
          delegatedFrom,
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      });
      expect(linkedDelegatedAstra.result).toMatchObject({ code: "invalid_request" });
      expect(linkedDelegatedAstra.launched).toHaveLength(0);

      // 3. Spoofed workflowRun from local thread carrying inherited caller.linkOrigin stays subject to policy and drops workflowRun tag.
      const inheritedLinkCaller = makeCallerThread(
        {
          instanceId: codex,
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "ultra" }],
        },
        {
          linkOrigin: {
            sessionId: "link:inherited",
            label: "Inherited Peer",
            access: "full-access",
          },
        },
      );
      const spoofedInheritedSolMedium = yield* launchGuardCase({
        callerThread: inheritedLinkCaller,
        params: {
          workflowRun,
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      });
      expect(spoofedInheritedSolMedium.result).toMatchObject({ code: "invalid_request" });
      expect(spoofedInheritedSolMedium.launched).toHaveLength(0);

      const spoofedInheritedAccepted = yield* launchGuardCase({
        callerThread: inheritedLinkCaller,
        params: {
          workflowRun,
          modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
        },
      });
      expect(spoofedInheritedAccepted.launched).toHaveLength(1);
      expect(spoofedInheritedAccepted.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "ultra" },
      ]);
      expect(spoofedInheritedAccepted.launched[0]?.workflowRun).toBeUndefined();

      // 4. Spoofed workflowRun from linked client with senderThread stays subject to policy and drops workflowRun tag.
      const spoofedSenderThread = yield* launchGuardCase({
        linked: true,
        senderThread: {
          environmentId: EnvironmentId.make("env:laptop"),
          threadId: ThreadId.make("thread:laptop-sender"),
          title: "Sender",
        },
        params: {
          workflowRun,
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      });
      expect(spoofedSenderThread.result).toMatchObject({ code: "invalid_request" });
      expect(spoofedSenderThread.launched).toHaveLength(0);

      // 5. Spoofed workflowRun from linked client with delegatedFrom stays subject to policy and drops workflowRun tag.
      const spoofedDelegatedFrom = yield* launchGuardCase({
        linked: true,
        params: {
          workflowRun,
          delegatedFrom,
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      });
      expect(spoofedDelegatedFrom.result).toMatchObject({ code: "invalid_request" });
      expect(spoofedDelegatedFrom.launched).toHaveLength(0);

      // 6. Genuine direct remote workflow positive control stays exempt and preserves workflowRun tagging.
      const genuineWorkflow = yield* launchGuardCase({
        linked: true,
        params: {
          workflowRun,
          modelSelection: {
            instanceId: codex,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        },
      });
      expect(genuineWorkflow.launched).toHaveLength(1);
      expect(genuineWorkflow.launched[0]?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "medium" },
      ]);
      expect(genuineWorkflow.launched[0]?.workflowRun).toEqual(workflowRun);

      // ...but not once this host has lost its own policy.
      const lostPath = path.join(dir, "policy-lost.json");
      yield* writeUnit2Policy(lostPath);
      const launchedAfterLoss: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const receiver = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: launchedAfterLoss,
        policyPath: lostPath,
        providers: makePolicyProviders(),
        linked: true,
      });
      yield* fileSystem.remove(lostPath);
      const refusedStep = yield* receiver.call("t3_thread_launch", {
        title: "Step after loss",
        projectId: receiver.projectId,
        workflowRun,
        modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
      });
      expect(refusedStep.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("fail-closed"),
      });
      expect(launchedAfterLoss).toHaveLength(0);

      // 7. A fresh install launches without a policy; an invalid one fails closed with one warning.
      for (const mode of ["missing", "invalid"] as const) {
        const altPath = path.join(dir, `policy-${mode}.json`);
        if (mode === "invalid") {
          yield* writeUnit2Policy(altPath, (raw) => {
            editRow(raw, "claude-opus-5-5", { effortOption: "efort" });
          });
        }
        const warnings: Array<string> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn")
            warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
        });
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          policyPath: altPath,
          providers: makePolicyProviders(),
          logger,
        });
        for (const key of ["a", "b"]) {
          yield* call("t3_thread_launch", {
            title: `Fallback ${mode} ${key}`,
            projectId,
            modelSelection: {
              instanceId: codex,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "medium" }],
            },
          });
        }
        const warned = warnings.filter((w) => w.includes(altPath));
        expect([launched.length, warned.length]).toEqual(mode === "missing" ? [2, 0] : [0, 1]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses t3_project_create on an untrusted server, even for its own repository", () =>
  Effect.gen(function* () {
    const untrustedRepoPath = UntrustedRepoPath.make("/projects/audited");
    const { call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      untrustedRepoPath,
    });
    for (const input of [{ title: "New" }, { title: "Own", workspaceRoot: untrustedRepoPath }]) {
      expect(yield* call("t3_project_create", input)).toMatchObject([
        { isFailure: true, result: { message: expect.stringContaining("untrusted session") } },
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses MCP t3_project_create and t3_project_update attempts to add, change, or clear runBeforeReview scripts",
  () =>
    Effect.gen(function* () {
      const ownerGate = {
        id: "pre-check",
        name: "PreCheck",
        command: "vp run check",
        icon: "lint" as const,
        runOnWorktreeCreate: false,
        runBeforeReview: true,
      };
      const regular = {
        id: "dev",
        name: "Dev",
        command: "vp dev",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        defaultProjectScripts: [ownerGate],
      });

      const invalidReq = [{ isFailure: true, result: { code: "invalid_request" } }];
      // 1. t3_project_create cannot register a runBeforeReview script
      expect(
        yield* call("t3_project_create", {
          title: "Injected",
          workspaceRoot: "/projects/injected",
          scripts: [ownerGate],
        }),
      ).toMatchObject(invalidReq);

      // 2. t3_project_update cannot clear/drop the owner's runBeforeReview script
      expect(yield* call("t3_project_update", { projectId, scripts: [regular] })).toMatchObject(
        invalidReq,
      );
      // 3. t3_project_update cannot swap the owner's command or name
      expect(
        yield* call("t3_project_update", {
          projectId,
          scripts: [{ ...ownerGate, command: "exit 0" }],
        }),
      ).toMatchObject(invalidReq);
      expect(
        yield* call("t3_project_update", {
          projectId,
          scripts: [{ ...ownerGate, name: "Renamed" }],
        }),
      ).toMatchObject(invalidReq);
      // 4. t3_project_update cannot add an extra fake runBeforeReview script
      expect(
        yield* call("t3_project_update", {
          projectId,
          scripts: [ownerGate, { ...regular, id: "fake", runBeforeReview: true }],
        }),
      ).toMatchObject(invalidReq);
      // 5. Preserving the owner's runBeforeReview script intact allows editing other scripts
      const okUpdate = yield* call("t3_project_update", {
        projectId,
        scripts: [ownerGate, regular],
      });
      expect(okUpdate).toMatchObject([{ isFailure: false }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("notifyOnCompletion wakes the caller after a restart resumes the launched thread", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("launch-notice-restart");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "claude-test" };
    const projectId = ProjectId.make("project:launch-notice");
    const callerId = ThreadId.make("thread:launch-notice-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-notice-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    yield* Effect.provide(Effect.void, databaseLayer);
    // Each build is a server on the same database; the second runs startup recovery.
    const makeServer = (restarted: boolean) =>
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-launch-notice-",
              name: "launch-notice-restart",
              databaseLayer,
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              settings: { continueThreadsAfterServerUpdate: true },
              runEffectWorker: true,
              recoverOnStartup: restarted,
            }),
            ProviderRegistryMock.layer([]),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider-session:launch-notice",
              thread: {
                threadId: callerId,
                providerSessionId: "provider-session:launch-notice",
                providerInstanceId: instanceId,
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
            DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
        Layer.fresh,
      );
    const seen = Effect.fnUntraced(function* (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const eventSink = yield* EventSink.EventSinkV2;
      return yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(({ event }) => predicate(event)),
        Stream.runHead,
      );
    });

    const turnStarted = Effect.fnUntraced(function* (index: number) {
      const known = new Set(turns.slice(0, index).map((entry) => entry.turn.attemptId));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          !known.has(event.payload.runAttemptId),
      );
      return turns[index]!;
    });
    const completeTurn = Effect.fnUntraced(function* ({
      turn,
      events,
    }: McpToolkitSupport.ScriptedStartedTurn) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = providerTurns.find((entry) => entry.runAttemptId === turn.attemptId)!;
      const completedAt = yield* DateTime.now;
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      );
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make("seed:project:launch-notice"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "launch-notice",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-caller"),
        threadId: callerId,
        projectId,
        title: "Caller",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-caller"),
        threadId: callerId,
        messageId: MessageId.make("message:start-caller"),
        text: "Launch a thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = yield* turnStarted(0);
      const toolkit = yield* ProjectToolkit;
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Child",
          message: "Long work",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runDrain);
      yield* turnStarted(1);
      yield* completeTurn(caller);
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService)
        .prepareForShutdown;
    }).pipe(Effect.provide(makeServer(false)));

    yield* Effect.gen(function* () {
      const resumed = yield* turnStarted(2);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = yield* orchestrator.getThreadProjection(resumed.turn.threadId);
      expect(child.runs.at(-1)?.restartContinuationOfRunId).toBe(turns[1]!.turn.runId);
      yield* completeTurn(resumed);
      const woken = yield* seen(
        (event) =>
          event.type === "run.created" &&
          event.threadId === callerId &&
          event.payload.id !== turns[0]!.turn.runId,
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.flatten));
      expect(Option.isSome(woken), "the caller hears that the resumed run ended").toBe(true);
    }).pipe(Effect.provide(makeServer(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
