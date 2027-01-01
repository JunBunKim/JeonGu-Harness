import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DispatchDecision,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadInput } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CheckCapacity, InspectTest, type TestInspector } from "./checkCapacity.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as DispatchPolicy from "../orchestration-v2/DispatchPolicy.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { editRow, layerPolicyFile, makePolicyWriter } from "../../testkit/DispatchPolicyFixture.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import { it } from "../testUtils/overlappingIt.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
  /** The providers the box lists, or "unreadable" when listing them fails there. */
  readonly providers: Ref.Ref<ReadonlyArray<ServerProvider> | "unreadable">;
  /** Model ids the box's settings hide from its lists, by instance; read when the box starts. */
  readonly hiddenModels: Ref.Ref<Readonly<Record<string, ReadonlyArray<string>>>>;
  /** Every thread id a launch there reached, repeats included. */
  readonly launches: Ref.Ref<ReadonlyArray<ThreadId>>;
  /** Workflow origin recorded on the launched thread there, if any. */
  readonly workflowRun: Ref.Ref<ThreadLaunch.ThreadLaunchInput["workflowRun"] | null>;
  /** Optional synthetic modelSelection returned by launch to test post-launch mismatch reconciliation. */
  readonly overrideLaunchedModelSelection: Ref.Ref<ModelSelection | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
    providers: yield* Ref.make<ReadonlyArray<ServerProvider> | "unreadable">([boxClaude]),
    hiddenModels: yield* Ref.make<Readonly<Record<string, ReadonlyArray<string>>>>({}),
    launches: yield* Ref.make<ReadonlyArray<ThreadId>>([]),
    workflowRun: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["workflowRun"] | null>(null),
    overrideLaunchedModelSelection: yield* Ref.make<ModelSelection | null>(null),
  } satisfies BoxThread;
});

const boxRepository = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
} as const;

/** The box's projects: more than a page, with an archived clone first and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: ProjectId.make("project:box-archived"),
    title: "old app",
    workspaceRoot: "/srv/old-app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

interface BoxOptions {
  readonly capacity?: Effect.Effect<boolean>;
  readonly inspectTest?: TestInspector;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
  /** The dispatch policy file the box reads; without one, it checks nothing. */
  readonly policyPath?: string;
}

const serveBox = (thread: BoxThread, options?: BoxOptions) =>
  servePeer(box, boxToolkitLayer(thread, options));

const checkedCommit = "a".repeat(40);
const layerCleanGit = (checkout = { dirty: false }) =>
  Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (real) =>
      GitVcsDriver.GitVcsDriver.of({
        ...real,
        execute: (input) =>
          input.operation !== "automaticDelegation.cleanRevision"
            ? real.execute(input)
            : Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: input.args.includes("--show-prefix")
                  ? "\n"
                  : input.args.includes("ls-files")
                    ? "H apps/server/src/peer/RemoteDelegation.test.ts\0"
                    : input.args.includes("ls-tree")
                      ? "100644 blob " + checkedCommit
                      : `# branch.oid ${checkedCommit}\0# branch.head main\0${checkout.dirty ? "? new.ts\0" : ""}`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
      }),
    ),
  );

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const projects =
    workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const launchedWith = yield* Ref.get(thread.launchedWith);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(launchedWith === null ? {} : { modelSelection: launchedWith.modelSelection }),
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (
    status: OrchestrationV2Run["status"],
    id: RunId = runId,
    ordinal = 1,
    userMessageId: MessageId = MessageId.make(`msg:${id}`),
  ): OrchestrationV2Run => ({
    id,
    threadId: ThreadId.make("thread:box"),
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make("attempt:box"),
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerTurnOf = (model: string): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make("turn:box"),
    providerThreadId: ProviderThreadId.make("provider-thread:box"),
    nodeId: NodeId.make("node:box"),
    runAttemptId: RunAttemptId.make("attempt:box"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(0),
    completedAt: DateTime.makeUnsafe(0),
    model,
  });
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      if (shell === null) return null;
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return {
        ...idleThreadProjection(shell),
        runs: runless
          ? []
          : [
              runOf(status),
              ...(sent.length === 0
                ? []
                : [runOf(laterEnded ? "completed" : "running", boxLaterRunId, 2)]),
            ],
        providerTurns: model === null ? [] : [providerTurnOf(model)],
      };
    });
  const requireThreadRecords = (threadId: ThreadId) =>
    projectionOf(threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () => new Orchestrator.OrchestratorProjectionError({ threadId }),
      ),
    );
  const requireProjectThreadRecords = (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) =>
    projectionOf(input.threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () =>
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => requireProjectThreadRecords(input),
    getThreadRecords: (threadId) => requireThreadRecords(threadId),
    getRunCount: (threadId) =>
      requireThreadRecords(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            return {
              threadId: input.threadId,
              run: runOf("completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: runOf("running", boxQueuedRunId),
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          return {
            threadId: input.threadId,
            run: runOf(Option.isSome(laterDone) ? "completed" : "running", boxLaterRunId),
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: runOf("completed", yield* Ref.get(thread.nestedRunId)),
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: runOf(yield* Ref.get(thread.status), runId),
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled) ? { resultRun: runOf("completed", boxLaterRunId) } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: runOf(
            later ? "completed" : yield* Ref.get(thread.status),
            later ? boxLaterRunId : runId,
          ),
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { beforePosition } = options;
        if (beforePosition !== undefined && beforePosition < Number.MAX_SAFE_INTEGER) {
          yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
        }
        if (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill))) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const pageSize = yield* Ref.get(thread.pageSize);
        const matching =
          beforePosition === undefined
            ? visible
                .filter((entry) => entry.position > (options.afterPosition ?? -1))
                .slice(0, pageSize)
            : visible.filter((entry) => entry.position < beforePosition).slice(-pageSize);
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => {
            const baseItem = {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            };
            const item: OrchestrationV2TurnItem =
              type === "error"
                ? {
                    ...baseItem,
                    type: "error",
                    failure: {
                      class: "provider_error",
                      message: text,
                      code: null,
                      retryable: null,
                    },
                  }
                : {
                    ...baseItem,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  };
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item,
            };
          }),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier:
            beforePosition !== undefined &&
            matching.length > 0 &&
            visible[0]!.position < matching[0]!.position,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: runOf("running"),
          dispatch: { sequence: 0, storedEvents: [] },
        }),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.as({ sequence: 0, storedEvents: [] }),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) => {
      const queued = input.mode === "queue" || input.mode === "restart";
      return Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [] },
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: queued ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          },
          run: queued
            ? runOf(
                input.mode === "queue" ? "queued" : "starting",
                boxQueuedRunId,
                2,
                input.messageId,
              )
            : runOf("running", boxLaterRunId, 2, input.messageId),
          turnItem: null,
          // As an agent that cannot restart its turn does: the message runs as the next one, which
          // may have started by the time the send is read back.
          delivery:
            input.mode === "restart" ? "restarted" : queued ? "queued" : ("started" as const),
        }),
      );
    },
  } satisfies Partial<Threads>;
  const layerBoxCore = (() => {
    const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-remote-delegation-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  })();
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base) =>
      ThreadManagement.ThreadManagementService.of({
        ...base,
        getThreadShell: (threadId) =>
          there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
        getProjectThreadRecords: (input, kinds, options) =>
          there(requireProjectThreadRecords(input), (real) =>
            real.getProjectThreadRecords(input, kinds, options),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          there(requireThreadRecords(threadId), (real) =>
            real.getThreadRecords(threadId, kinds, options),
          ),
        getRunCount: (threadId) =>
          there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
        waitForThread: (input) =>
          there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
        getTimelinePage: (threadId, options) =>
          there(mocked.getTimelinePage(threadId, options), (real) =>
            real.getTimelinePage(threadId, options),
          ),
        getMessagesById: (threadId, ids) =>
          there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
        interruptThread: (input) =>
          there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
        dispatch: (command) =>
          there(mocked.dispatch(command), (real) =>
            recordStop(command.commandId, "thread.stop").pipe(
              Effect.when(Effect.succeed(command.type === "thread.stop")),
              Effect.andThen(real.dispatch(command)),
            ),
          ),
        stopDelegatedTasks: (input) =>
          there(mocked.stopDelegatedTasks(input), (real) =>
            recordStop(input.commandId, "delegated-tasks").pipe(
              Effect.andThen(real.stopDelegatedTasks(input)),
            ),
          ),
        sendToThread: (input) =>
          there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
      }),
    ),
  );
  const boxProviders = Ref.get(thread.providers).pipe(
    Effect.filterOrElse(
      (providers): providers is ReadonlyArray<ServerProvider> => providers !== "unreadable",
      () => Effect.die("The box cannot list its providers."),
    ),
  );
  const layerBoxLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Effect.gen(function* () {
            const runless = yield* Ref.get(thread.runless);
            yield* Ref.set(thread.launched, input.threadId!);
            yield* Ref.update(thread.launches, (seen) => [...seen, input.threadId!]);
            yield* Ref.set(thread.linkOrigin, input.linkOrigin ?? null);
            yield* Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null);
            yield* Ref.set(thread.workflowRun, input.workflowRun ?? null);
            yield* Ref.set(thread.message, input.initialMessage?.text ?? null);
            yield* Ref.set(thread.launchedWith, {
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              workspaceStrategy: input.workspaceStrategy,
            });
            yield* Effect.flatten(Ref.get(thread.afterLaunch));
            const overrideSelection = yield* Ref.get(thread.overrideLaunchedModelSelection);
            return {
              threadId: input.threadId!,
              projection: {
                ...idleThreadProjection({
                  ...liveThreadShell(input.threadId!, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: overrideSelection ?? input.modelSelection ?? modelSelection,
                }),
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [runOf("running", runId, 1, input.initialMessage.messageId)]
                    : [],
              },
              resumed: false,
            };
          }),
      }),
    ),
  );
  const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(box.environmentId),
    getDescriptor: Effect.succeed(box),
  });
  const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provide(layerBoxPeerLinks),
    Layer.provide(layerBoxEnv),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
          ManagedProjectFolders.ManagedProjectFolders.of({ ...real, namedProjectsRoot: "/p" }),
        ),
      ),
    ),
    Layer.provide(
      Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (real) =>
          ProviderRegistry.ProviderRegistry.of({ ...real, getProviders: boxProviders }),
        ),
      ).pipe(Layer.provide(ProviderRegistryMock.layer([boxClaude]))),
    ),
    Layer.provide(
      Layer.effect(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        Effect.map(ProviderAdapterRegistry.ProviderAdapterRegistryV2, (real) => ({
          ...real,
          list: () =>
            boxProviders.pipe(
              Effect.map((providers) => providers.map(({ instanceId }) => instanceId)),
            ),
        })),
      ).pipe(Layer.provide(ProviderAdapterRegistry.layerFromAdapters([]))),
    ),
    Layer.provide(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
            // More than a page, so finding the project with this repository pages.
            listPage: ({ cursor, limit }) =>
              Effect.succeed({
                projects: projects.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(
      Layer.unwrap(
        Ref.get(thread.hiddenModels).pipe(
          Effect.map((hidden) =>
            ServerSettings.layerTest({
              ...(options?.defaultThreadEnvMode === undefined
                ? {}
                : { defaultThreadEnvMode: options.defaultThreadEnvMode }),
              providerModelPreferences: Object.fromEntries(
                Object.entries(hidden).map(([instance, hiddenModels]) => [
                  instance,
                  { hiddenModels: [...hiddenModels], modelOrder: [] },
                ]),
              ),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(
      options?.policyPath === undefined
        ? DispatchPolicy.layerUncheckedForTest
        : layerPolicyFile(options.policyPath),
    ),
    Layer.provide(layerCleanGit()),
    Layer.provide(
      options?.inspectTest ? Layer.succeed(InspectTest, options.inspectTest) : Layer.empty,
    ),
    Layer.provide(Layer.succeed(CheckCapacity, options?.capacity ?? Effect.succeed(true))),
    Layer.provide(layerBoxSupport),
    Layer.provide(layerBoxCore),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  /** The dispatch policy file the laptop reads; without one, it has no policy reader. */
  policyPath?: string,
  localProviders: ReadonlyArray<ServerProvider> = [],
  inspectTest?: TestInspector,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const laptopProject: Project = {
      id: ProjectId.make("project:laptop"),
      title: "app",
      workspaceRoot: "/home/me/app",
      // A cold enrichment cache: the project itself reports no identity yet.
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const laptopRepoIdentity: RepositoryIdentity = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    };
    const checkout = { dirty: false };
    const layerHere = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.effect(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
                RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                  ...real,
                  resolve: (cwd) =>
                    Effect.succeed(cwd === "/home/me/app" ? laptopRepoIdentity : null),
                }),
              ),
            ),
          ),
        ),
      ),
      Layer.provide(layerCleanGit(checkout)),
      Layer.provide(inspectTest ? Layer.succeed(InspectTest, inspectTest) : Layer.empty),
      Layer.provide(ProviderRegistryMock.layer(localProviders)),
      Layer.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
      Layer.provide(
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (real) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: () => Effect.succeedSome(laptopProject),
            }),
          ),
        ),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(
        policyPath === undefined
          ? DispatchPolicy.layerUncheckedForTest
          : layerPolicyFile(policyPath),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      checkout,
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        Effect.gen(function* () {
          const afterSend = yield* Ref.make(Effect.void);
          const result = yield* server.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...scope,
              afterResponseSent: (work) => Ref.set(afterSend, work),
            }),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
          if (!result.isError) yield* Effect.flatten(Ref.get(afterSend));
          return result;
        }),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /** True drops the read; a message refuses it as an invalid call. */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const dropped = dropRead?.(rpc.params.arguments);
        if (typeof dropped === "string") {
          const error = { code: -32602, message: dropped };
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: rpc.id, error }));
        }
        if (dropped) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection);
    return { thread, b, offers, database, a };
  });

it.effect("a repository check with a different checkout refuses before launching a worker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const result = yield* a.call("delegate_task", {
        repositoryCheck: { kind: "references", symbol: "readTask", commit: "b".repeat(40) },
        clientRequestId: "stale-revision",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("requires a clean checkout");
      expect(yield* Ref.get(thread.launches)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      // The parent runs with full access; the link allows less.
      const { thread, a } = yield* setupDelegation({
        access: "auto-accept-edits",
        parentModelSelection,
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        const { thread, a } = yield* setupDelegation({
          access,
          parentModelSelection: { ...modelSelection, options: [effort, mode] },
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there runs on it with the options saved there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b } = yield* setupDelegation();
      const saved = {
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* b.settings.updateSettings({ defaultModelSelection: saved });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const solModel = "gpt-6.2-sol";
const astraModel = "gpt-6.2-astra";
const opusModel = "claude-opus-5-5";
const reasoningEffort = (value: string) => ({ id: "reasoningEffort", value });
const selectOption = (id: string, values: ReadonlyArray<string>) =>
  ({
    id,
    label: id,
    type: "select",
    options: values.map((value) => ({ id: value, label: value })),
  }) satisfies ProviderOptionDescriptor;
const describedModel = (
  slug: string,
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
) => ({ slug, name: slug, isCustom: false, capabilities: { optionDescriptors } });
const codexEfforts = [selectOption("reasoningEffort", ["medium", "high", "ultra"])];
/** The box's Codex, with the policy's Codex models, under the laptop's Codex instance id. */
const boxCodex: ServerProvider = {
  ...boxClaude,
  instanceId,
  driver,
  models: [describedModel(solModel, codexEfforts), describedModel(astraModel, codexEfforts)],
};
/** The box's Claude also lists Opus, whose effort there stops short of the policy's default. */
const boxPolicyClaude: ServerProvider = {
  ...boxClaude,
  models: [
    ...boxClaude.models,
    describedModel(opusModel, [selectOption("effort", ["low", "medium"])]),
  ],
};

/**
 * Runs `body` with the names of the tools the laptop calls on the box, in order; a capabilities
 * read with a search is recorded as `orchestrator_capabilities search=<term>`. With
 * `failSearches`, every such search fails on the way there.
 */
const recordingForwarded = <A, E>(
  body: (
    forwarded: ReadonlyArray<string>,
  ) => Effect.Effect<
    A,
    E,
    Scope.Scope | FileSystem.FileSystem | Path.Path | Layer.Success<typeof NodeHttpServer.layerTest>
  >,
  options: {
    readonly failSearches?: boolean;
    readonly intercept?: (name: string, id: unknown) => Response | Promise<Response> | undefined;
  } = {},
) =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const forwarded: Array<string> = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      if (body?.startsWith("{")) {
        const rpc: {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: { search?: string } };
        } = JSON.parse(body);
        const search = rpc.params?.arguments?.search;
        if (rpc.method === "tools/call" && rpc.params?.name !== undefined) {
          forwarded.push(
            search === undefined ? rpc.params.name : `${rpc.params.name} search=${search}`,
          );
          if (search !== undefined && options.failSearches === true) {
            return Promise.reject(new TypeError("The route to the box dropped."));
          }
          const intercepted = options.intercept?.(rpc.params.name, rpc.id);
          if (intercepted !== undefined) return Promise.resolve(intercepted);
        }
      }
      return nativeFetch(input, init);
    };
    return yield* Effect.scoped(body(forwarded)).pipe(
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  });

/**
 * The laptop, reading a copy of the live policy when `policy` is set, linked with full access to
 * a box that lists `providers`, with its parent on `parentSelection`.
 */
const linkedLaptop = Effect.fnUntraced(function* (options: {
  readonly capacity?: Effect.Effect<boolean>;
  readonly localTest?: TestInspector;
  readonly peerTest?: TestInspector;
  readonly policy: boolean;
  readonly localProviders?: ReadonlyArray<ServerProvider>;
  readonly boxPolicy?: boolean;
  readonly parentSelection?: ModelSelection;
  readonly providers?: ReadonlyArray<ServerProvider> | "unreadable";
  readonly hiddenModels?: Readonly<Record<string, ReadonlyArray<string>>>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-linked-policy-" });
  const policyPath = path.join(directory, "orchestration-policy.json");
  const boxPolicyPath = path.join(directory, "box-orchestration-policy.json");
  const writePolicy = makePolicyWriter(policyPath);
  const writeBoxPolicy = makePolicyWriter(boxPolicyPath);
  if (options.policy) yield* writePolicy();
  if (options.boxPolicy) yield* writeBoxPolicy();
  const thread = yield* makeBoxThread;
  yield* Ref.set(thread.providers, options.providers ?? [boxCodex, boxPolicyClaude]);
  yield* Ref.set(thread.hiddenModels, options.hiddenModels ?? {});
  const b = yield* serveBox(thread, {
    ...(options.boxPolicy && { policyPath: boxPolicyPath }),
    ...(options.capacity && { capacity: options.capacity }),
    ...(options.peerTest && { inspectTest: options.peerTest }),
  });
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const a = yield* makeLaptop(
    database,
    offers,
    undefined,
    undefined,
    options.policy ? policyPath : undefined,
    options.localProviders,
    options.localTest,
  );
  yield* linkTo(a.links, b, "full-access");
  yield* seedParent(a, options.parentSelection);
  const delegate = (target: Record<string, unknown>, clientRequestId?: string) =>
    a
      .call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, ...target },
        mode: "async",
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
      })
      .pipe(
        Effect.map((result) => ({
          isError: result.isError === true,
          text: JSON.stringify(result.content),
          failure:
            result.isError === true
              ? (JSON.parse((result.content[0] as { readonly text: string }).text) as {
                  readonly code: string;
                  readonly message: string;
                })
              : undefined,
          reply: result.structuredContent as
            | { readonly taskId: NodeId; readonly dispatch?: OrchestrationV2DispatchDecision }
            | undefined,
        })),
      );
  const enableRouting = Effect.gen(function* () {
    const link = Option.getOrThrow(yield* a.links.get(box.environmentId));
    yield* writePolicy((raw) =>
      Object.assign(raw, {
        automaticDelegation: {
          environmentId: box.environmentId,
          projectId: "project:laptop",
          peerProjectId: boxProject,
          linkedAt: DateTime.formatIso(link.linkedAt),
        },
      }),
    );
  });
  return { thread, a, b, delegate, policyPath, writePolicy, writeBoxPolicy, enableRouting };
});

const count = (names: ReadonlyArray<string>, name: string) =>
  names.filter((candidate) => candidate === name).length;
const capabilityReads = (names: ReadonlyArray<string>) =>
  names.filter((name) => name.startsWith("orchestrator_capabilities"));
/** The box's Codex, where Sol is a legacy model: only a search lists it. */
const boxCodexLegacySol: ServerProvider = {
  ...boxCodex,
  models: [
    { ...describedModel(solModel, codexEfforts), isLegacy: true },
    describedModel(astraModel, codexEfforts),
  ],
};

it.effect("a local check stays local when routing is enabled before a retry", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { a, enableRouting } = yield* linkedLaptop({
        policy: true,
        localProviders: [boxCodex],
      });
      const input = {
        repositoryCheck: { kind: "references", symbol: "readTask", commit: checkedCommit },
        clientRequestId: "local-then-remote",
        target: { providerInstanceId: instanceId, model: solModel },
      };
      for (const extra of [
        { task: "Unrelated instructions" },
        { title: "Private" },
        { isolation: "worktree" },
        { target: { environmentId: box.environmentId } },
      ]) {
        expect((yield* a.call("delegate_task", { ...input, ...extra })).isError).toBe(true);
      }
      expect(
        (yield* a.call("delegate_task", { repositoryCheck: input.repositoryCheck })).isError,
      ).toBe(true);
      const badPath = yield* a
        .call("delegate_task", {
          ...input,
          repositoryCheck: {
            kind: "test",
            file: "apps/server/src/../bad.test.ts",
            commit: checkedCommit,
          },
        })
        .pipe(Effect.flip);
      expect(badPath).toMatchObject({ _tag: "InvalidParams" });
      const first = yield* a.call("delegate_task", input);
      expect(first.isError, JSON.stringify(first.content)).toBe(false);
      expect(first.structuredContent).not.toHaveProperty("remoteChild");
      yield* enableRouting;
      const second = yield* a.call("delegate_task", input, {
        ...parentScope,
        requestNamespace: "resumed",
      });
      expect(second.structuredContent).toMatchObject({
        taskId: (first.structuredContent as { readonly taskId: NodeId }).taskId,
      });
      expect(forwarded).toEqual([]);
    }),
  ),
);

const testEvidence: TestInspector = (root, check) =>
  Effect.map(DateTime.now, (now) => ({
    receipt: { checkout: root },
    sampledAt: DateTime.toEpochMillis(now),
    commit: check.commit,
    budget: { checkout: root, file: check.file, workers: 1 },
  }));

it.effect("a check offloads without local test evidence and fails closed on local fallback", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const inputs = yield* Ref.make(0);
      const peerReady = yield* Ref.make(false);
      const { a, enableRouting } = yield* linkedLaptop({
        policy: true,
        localProviders: [boxCodex],
        localTest: (root, check) =>
          Ref.getAndUpdate(inputs, (n) => n - 1).pipe(
            Effect.flatMap((n) => (n > 0 ? testEvidence(root, check) : Effect.succeed(null))),
          ),
        peerTest: (root, check) =>
          Ref.get(peerReady).pipe(
            Effect.flatMap((ready) => (ready ? testEvidence(root, check) : Effect.succeed(null))),
          ),
      });
      yield* enableRouting;
      const run = (clientRequestId: string) =>
        a.call("delegate_task", {
          clientRequestId,
          repositoryCheck: {
            kind: "test",
            file: "apps/server/src/peer/RemoteDelegation.test.ts",
            commit: checkedCommit,
          },
          target: { providerInstanceId: instanceId, model: solModel },
        });
      const unready = yield* run("no-receipt");
      expect(unready.isError).toBe(true);
      expect(JSON.stringify(unready.content)).toContain("one-worker");
      expect(count(forwarded, "t3_project_list")).toBe(1);
      expect(count(forwarded, "t3_thread_launch")).toBe(0);
      yield* Ref.set(inputs, 1);
      const local = yield* run("verified");
      expect(local.isError, JSON.stringify(local.content)).toBe(false);
      expect(local.structuredContent).not.toHaveProperty("remoteChild");
      expect(count(forwarded, "t3_thread_launch")).toBe(0);
      yield* Ref.set(inputs, 0);
      yield* Ref.set(peerReady, true);
      const remote = yield* run("peer-only-budget");
      expect(remote.isError, JSON.stringify(remote.content)).toBe(false);
      expect(remote.structuredContent).toMatchObject({
        remoteChild: { environmentId: box.environmentId },
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
    }),
  ),
);

it.effect("an untargeted check reaches the pinned peer once across a parent session change", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { a, thread, enableRouting } = yield* linkedLaptop({
        policy: true,
        localProviders: [boxCodex],
        localTest: testEvidence,
        peerTest: testEvidence,
      });
      yield* enableRouting;
      expect((yield* a.call("orchestrator_capabilities", {})).structuredContent).toMatchObject({
        features: { automaticRepositoryChecks: true },
      });
      const input = {
        repositoryCheck: {
          kind: "test",
          file: "apps/server/src/peer/RemoteDelegation.test.ts",
          commit: checkedCommit,
        },
        clientRequestId: "automatic",
        target: { providerInstanceId: instanceId, model: solModel },
      };
      const first = yield* a.call("delegate_task", input);
      expect(first.isError, JSON.stringify(first.content)).toBe(false);
      expect(first.structuredContent).toMatchObject({
        remoteChild: { environmentId: box.environmentId },
      });
      expect(yield* Ref.get(thread.message)).toContain("RemoteDelegation.test.ts --maxWorkers=1");
      expect((yield* Ref.get(thread.delegatedFrom))?.title).toBe("Repository check");
      a.checkout.dirty = true;
      const second = yield* a.call("delegate_task", input, {
        ...parentScope,
        requestNamespace: "reconnected",
      });
      const taskId = (first.structuredContent as { readonly taskId: NodeId }).taskId;
      expect(second.structuredContent).toMatchObject({ taskId });
      const fresh = yield* a.call("delegate_task", { ...input, clientRequestId: "dirty" });
      expect(JSON.stringify(fresh.content)).toContain("requires a clean checkout");
      a.checkout.dirty = false;
      const changed = yield* a.call("delegate_task", {
        ...input,
        repositoryCheck: { kind: "references", symbol: "readTask", commit: checkedCommit },
      });
      expect(changed.isError).toBe(true);
      const busy = yield* a.call("delegate_task", { ...input, clientRequestId: "while-busy" });
      expect(busy.isError, JSON.stringify(busy.content)).toBe(false);
      expect(busy.structuredContent).not.toHaveProperty("remoteChild");
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
      yield* Ref.set(thread.reply, "Checks passed.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, taskId)).toMatchObject({
        status: "completed",
        result: "Checks passed.",
      });
      const free = yield* a.call("delegate_task", { ...input, clientRequestId: "after-finish" });
      expect(free.structuredContent).toMatchObject({
        remoteChild: { environmentId: box.environmentId },
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(2);
    }),
  ),
);

it.effect(
  "a busy peer stays local, a late refusal releases its slot, and only one concurrent check goes remote",
  () =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const room = yield* Ref.make(0);
        const { a, enableRouting } = yield* linkedLaptop({
          policy: true,
          localProviders: [boxCodex],
          capacity: Ref.getAndUpdate(room, (n) => n - 1).pipe(Effect.map((n) => n > 0)),
        });
        yield* enableRouting;
        const run = (clientRequestId: string) =>
          a.call("delegate_task", {
            clientRequestId,
            repositoryCheck: { kind: "references", symbol: "readTask", commit: checkedCommit },
            target: { providerInstanceId: instanceId, model: solModel },
          });
        const local = yield* run("busy");
        expect(local.isError).toBe(false);
        expect(local.structuredContent).not.toHaveProperty("remoteChild");
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
        yield* Ref.set(room, 1);
        const refused = yield* run("late");
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("can no longer run");
        yield* Ref.set(room, 5);
        const race = yield* Effect.all([run("one"), run("two")], { concurrency: 2 });
        for (const result of race)
          expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(
          race.filter((r) => Object.hasOwn(r.structuredContent as object, "remoteChild")),
        ).toHaveLength(1);
        expect(count(forwarded, "t3_thread_launch")).toBe(2);
      }),
    ),
);

it.effect(
  "definite pre-launch refusals release active_peer while JSON-RPC -32603 and retry stay locked",
  () => {
    const nextLaunchReply: Array<(id: unknown) => Response> = [];
    const mcpRefusal = (code: string, message: string) => (id: unknown) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ code, message }) }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const jsonRpcError = (code: number, message: string) => (id: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    return recordingForwarded(
      (forwarded) =>
        Effect.gen(function* () {
          const { a, thread, enableRouting } = yield* linkedLaptop({
            policy: true,
            localProviders: [boxCodex],
          });
          yield* enableRouting;
          const run = (clientRequestId: string) =>
            a.call("delegate_task", {
              clientRequestId,
              repositoryCheck: { kind: "references", symbol: "readTask", commit: checkedCommit },
              target: { providerInstanceId: instanceId, model: solModel },
            });

          for (const [code, message] of [
            ["model_unavailable", "Model not advertised on peer."],
            ["invalid_request", "Policy refused dispatch on peer."],
            ["provider_unavailable", "Provider offline on peer."],
          ] as const) {
            nextLaunchReply.push(mcpRefusal(code, message));
            const refused = yield* run(`refuse-${code}`);
            expect(refused.isError).toBe(true);
            expect(JSON.stringify(refused.content)).toContain(code);
          }

          // After definite pre-launch refusals, active_peer is free and the next check routes normally.
          const routed = yield* run("after-refusals");
          expect(routed.isError, JSON.stringify(routed.content)).toBe(false);
          expect(routed.structuredContent).toMatchObject({
            remoteChild: { environmentId: box.environmentId },
          });
          const taskId = (routed.structuredContent as { readonly taskId: NodeId }).taskId;
          yield* Ref.set(thread.reply, "Done.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, taskId)).toMatchObject({ status: "completed" });

          // JSON-RPC -32603 (e.g. peer shutdown/interruption) maps to orchestration_error and keeps
          // active_peer locked so a new check stays local instead of launching a duplicate remote run.
          nextLaunchReply.push(jsonRpcError(-32603, "Internal error"));
          const internal = yield* run("interrupted-launch");
          expect(internal.isError).toBe(true);
          expect(JSON.stringify(internal.content)).toContain("orchestration_error");

          const whileLocked = yield* run("while-locked");
          expect(whileLocked.isError, JSON.stringify(whileLocked.content)).toBe(false);
          expect(whileLocked.structuredContent).not.toHaveProperty("remoteChild");

          // Retrying the unconfirmed launch enters phase='retry': even a definite refusal stays locked.
          nextLaunchReply.push(mcpRefusal("invalid_request", "Peer busy on retry."));
          const retried = yield* run("interrupted-launch");
          expect(retried.isError).toBe(true);

          const stillLocked = yield* run("after-retry-refusal");
          expect(stillLocked.isError, JSON.stringify(stillLocked.content)).toBe(false);
          expect(stillLocked.structuredContent).not.toHaveProperty("remoteChild");
          expect(count(forwarded, "t3_thread_launch")).toBe(6);
        }),
      {
        intercept: (name, id) =>
          name === "t3_thread_launch" ? nextLaunchReply.shift()?.(id) : undefined,
      },
    );
  },
);

it.effect(
  "mismatch stop releases active_peer only when stopThere confirms the remote thread stopped",
  () => {
    let failStop = false;
    return recordingForwarded(
      (forwarded) =>
        Effect.gen(function* () {
          const { a, thread, enableRouting } = yield* linkedLaptop({
            policy: true,
            localProviders: [boxCodex],
          });
          yield* enableRouting;
          const run = (clientRequestId: string) =>
            a.call("delegate_task", {
              clientRequestId,
              repositoryCheck: { kind: "references", symbol: "readTask", commit: checkedCommit },
              target: { providerInstanceId: instanceId, model: solModel },
            });

          // Confirmed stopThere on reconcileRemoteDispatch mismatch releases active_peer.
          yield* Ref.set(thread.overrideLaunchedModelSelection, {
            instanceId,
            model: astraModel,
            options: [reasoningEffort("low")],
          });
          const confirmed = yield* run("mismatch-confirmed");
          expect(confirmed.isError).toBe(true);

          // Unconfirmed stopThere on mismatch keeps active_peer locked so the next check stays local.
          failStop = true;
          const unconfirmed = yield* run("mismatch-unconfirmed");
          expect(unconfirmed.isError).toBe(true);
          expect(count(forwarded, "t3_thread_launch")).toBe(2);

          yield* Ref.set(thread.overrideLaunchedModelSelection, null);
          failStop = false;
          const localAfterUnconfirmed = yield* run("after-unconfirmed-stop");
          expect(localAfterUnconfirmed.isError, JSON.stringify(localAfterUnconfirmed.content)).toBe(
            false,
          );
          expect(localAfterUnconfirmed.structuredContent).not.toHaveProperty("remoteChild");
          expect(count(forwarded, "t3_thread_launch")).toBe(2);
        }),
      {
        intercept: (name) =>
          name === "t3_thread_interrupt" && failStop
            ? Promise.reject(new TypeError("Peer unreachable during stop"))
            : undefined,
      },
    );
  },
);

it.effect("a linked Sol runs only at ultra: medium is refused here, and none is filled", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { thread, a, delegate } = yield* linkedLaptop({ policy: true });

      const medium = yield* delegate({
        providerInstanceId: instanceId,
        model: solModel,
        options: [reasoningEffort("medium")],
      });
      expect(medium.failure).toEqual({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message:
          'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass target.options.reasoningEffort: "ultra".',
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(0);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);

      const omitted = yield* delegate({ providerInstanceId: instanceId, model: solModel });
      expect(omitted.isError, omitted.text).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId,
        model: solModel,
        options: [reasoningEffort("ultra")],
      });
      expect(omitted.reply?.dispatch).toEqual({
        model: solModel,
        effort: reasoningEffort("ultra"),
        effortSource: "policy-default",
      });
      // Sol is listed there, so each call read the list once and searched nothing.
      expect(capabilityReads(forwarded)).toEqual([
        "orchestrator_capabilities",
        "orchestrator_capabilities",
      ]);
      // task_status on the task returns the decision stored with it.
      const status = yield* a.call("task_status", { taskId: omitted.reply!.taskId });
      expect((status.structuredContent as { dispatch?: unknown }).dispatch).toEqual(
        omitted.reply?.dispatch,
      );
    }),
  ),
);

it.effect.each([
  { label: "a carried medium", carried: "medium", options: undefined, accepted: false },
  { label: "a carried high", carried: "high", options: undefined, accepted: false },
  {
    label: "an explicit high",
    carried: "medium",
    options: [reasoningEffort("high")],
    accepted: true,
  },
] as const)("a linked Astra with $label is accepted: $accepted", ({ carried, options, accepted }) =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      // The parent runs Astra on the instance id and model the task inherits there.
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        parentSelection: { instanceId, model: astraModel, options: [reasoningEffort(carried)] },
      });
      const result = yield* delegate(options === undefined ? {} : { options });
      expect(result.isError, result.text).toBe(!accepted);
      if (!accepted) {
        expect(result.failure).toMatchObject({
          code: "invalid_request",
          message:
            'gpt-6.2-astra needs an explicit target.options.reasoningEffort: one of "high", "ultra".',
        });
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
        return;
      }
      expect(result.reply?.dispatch).toEqual({
        model: astraModel,
        effort: reasoningEffort("high"),
        effortSource: "explicit",
      });
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
        reasoningEffort("high"),
      ]);
    }),
  ),
);

it.effect(
  "a linked alias that a search there resolves to a policy model is refused with the list",
  () =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const neon = "gemini-4-neon";
        const agy: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("antigravity-box"),
          driver: ProviderDriverKind.make("antigravity"),
          models: [
            {
              ...describedModel(neon, [selectOption("thought_level", ["high"])]),
              aliases: ["antigravity-default"],
            },
          ],
        };
        const { delegate, writePolicy } = yield* linkedLaptop({
          policy: true,
          providers: [boxPolicyClaude, agy],
        });
        const alias = yield* delegate({ providerInstanceId: boxClaude.instanceId, model: "opus" });
        expect(alias.failure).toMatchObject({
          code: "invalid_request",
          message: `opus is not a model id that Box lists for ${boxClaude.instanceId}. Choices: claude-sonnet-4-6, ${opusModel}.`,
        });
        // The search finds Opus by its name, but only an exact id is accepted.
        expect(capabilityReads(forwarded)).toEqual([
          "orchestrator_capabilities",
          "orchestrator_capabilities search=opus",
        ]);
        yield* writePolicy((raw) => {
          restrictLinkedModels(raw);
          editRow(raw, neon, {
            providerDriver: agy.driver,
            effortOption: "thought_level",
            defaultEffort: "high",
            allowedEfforts: ["high"],
          });
        });
        const defaultAlias = yield* delegate({
          providerInstanceId: agy.instanceId,
          model: "antigravity-default",
        });
        expect(defaultAlias.failure).toMatchObject({
          code: "invalid_request",
          message: `antigravity-default is not a model id that Box lists for ${agy.instanceId}. Choices: ${neon}.`,
        });
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
      }),
    ),
);

const fable = "claude-fable-5-2";
const hydrogen = "gemini-4-hydrogen";
const restrictLinkedModels = (raw: { models: Record<string, unknown> }) => {
  delete raw.models[fable];
  Object.assign(raw, {
    prohibitedModels: [fable],
    manualOnlyModels: [hydrogen, "gemini-3.8-flash"],
  });
};

it.effect(
  "linked delegation refuses restricted ids and aliases before launch without effort rows",
  () =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const agy: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("antigravity-default-box"),
          driver: ProviderDriverKind.make("antigravity"),
          models: [
            { ...describedModel(hydrogen, []), aliases: ["antigravity-default"] },
            describedModel("gemini-3.8-flash-high", []),
          ],
        };
        const claude = {
          ...boxClaude,
          models: [{ ...describedModel(fable, []), aliases: ["fable-5.2"] }],
        };
        const hidden = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("claude-hidden"),
          models: [{ ...describedModel(fable, []), aliases: ["custom-fable-alias"] }],
        };
        const { a, delegate, writePolicy } = yield* linkedLaptop({
          policy: true,
          providers: [claude, agy, hidden],
          localProviders: [
            { ...boxClaude, models: [{ ...describedModel(fable, []), aliases: ["local-only"] }] },
            {
              ...agy,
              models: [
                { ...describedModel("gemini-4-neon", []), aliases: ["antigravity-default"] },
              ],
            },
          ],
          hiddenModels: { [agy.instanceId]: [hydrogen], [hidden.instanceId]: [fable] },
        });
        yield* writePolicy(restrictLinkedModels);
        const search = (term: string) =>
          a.call("orchestrator_capabilities", { environmentId: box.environmentId, search: term });
        expect((yield* search("fable-5.")).structuredContent).toMatchObject({
          providers: [{ models: [{ id: fable }] }, { models: [] }, { models: [] }],
        });
        expect((yield* search("custom-fable")).structuredContent).toMatchObject({
          providers: [{ models: [] }, { models: [] }, { models: [] }],
        });
        for (const [providerInstanceId, model, restrictedId] of [
          [claude.instanceId, fable, fable],
          [claude.instanceId, "fable-5.2", fable],
          [claude.instanceId, "local-only", fable],
          [hidden.instanceId, "CUSTOM-FABLE-ALIAS", fable],
          [agy.instanceId, "gemini-3.8-flash-high", "gemini-3.8-flash"],
          [agy.instanceId, "antigravity-default", hydrogen],
        ] as const) {
          const result = yield* delegate({ providerInstanceId, model });
          expect(result.failure?.code, model).toBe("invalid_request");
          expect(result.failure?.message, model).toContain(
            `${restrictedId} is ${restrictedId === fable ? "prohibited" : "manual-only"}`,
          );
        }
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
      }),
    ),
);

it.effect("a linked custom id takes precedence over a prohibited bundled alias", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { delegate, writePolicy } = yield* linkedLaptop({
        policy: true,
        providers: [{ ...boxClaude, models: [{ ...describedModel("fable", []), isCustom: true }] }],
        localProviders: [
          { ...boxClaude, models: [{ ...describedModel(fable, []), aliases: ["fable"] }] },
        ],
      });
      yield* writePolicy(restrictLinkedModels);
      const result = yield* delegate({ providerInstanceId: boxClaude.instanceId, model: "fable" });
      expect(result.isError, result.text).toBe(false);
      expect(result.reply?.dispatch?.model).toBe("fable");
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
    }),
  ),
);

it.effect(
  "a linked peer returning a prohibited model after launch is stopped without a receipt",
  () =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const { thread, a, delegate, writePolicy } = yield* linkedLaptop({
          policy: true,
          providers: [{ ...boxClaude, models: [] }],
        });
        yield* writePolicy(restrictLinkedModels);
        yield* Ref.set(thread.overrideLaunchedModelSelection, {
          instanceId: boxClaude.instanceId,
          model: fable,
        });
        const result = yield* delegate({
          providerInstanceId: boxClaude.instanceId,
          model: "old-peer-default",
        });
        expect(result.failure?.code).toBe("invalid_request");
        expect(count(forwarded, "t3_thread_launch")).toBe(1);
        expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      }),
    ),
);

it.effect("a linked model that only a search there lists is held to its policy row", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        providers: [boxCodexLegacySol],
      });
      const result = yield* delegate({ providerInstanceId: instanceId, model: solModel });
      expect(result.isError, result.text).toBe(false);
      expect(capabilityReads(forwarded)).toEqual([
        "orchestrator_capabilities",
        `orchestrator_capabilities search=${solModel}`,
      ]);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
        reasoningEffort("ultra"),
      ]);
      expect(result.reply?.dispatch).toEqual({
        model: solModel,
        effort: reasoningEffort("ultra"),
        effortSource: "policy-default",
      });
    }),
  ),
);

it.effect("a linked call under a policy is refused when its search there fails", () =>
  recordingForwarded(
    (forwarded) =>
      Effect.gen(function* () {
        const { delegate } = yield* linkedLaptop({ policy: true, providers: [boxCodexLegacySol] });
        const result = yield* delegate({ providerInstanceId: instanceId, model: solModel });
        expect(result.failure?.code).toBe("invalid_request");
        expect(result.failure?.message).toMatch(
          /^Cannot check this task against the dispatch policy: orchestrator_capabilities in Box failed: ./,
        );
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
      }),
    { failSearches: true },
  ),
);

it.effect("a linked instance that lists no models there takes a named model unchanged", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        providers: [{ ...boxCodex, models: [] }],
      });
      const result = yield* delegate({ providerInstanceId: instanceId, model: "gpt-5.5" });
      expect(result.isError, result.text).toBe(false);
      expect(result.reply?.dispatch).toEqual({
        model: "gpt-5.5",
        effort: null,
        effortSource: "provider-default",
      });
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId,
        model: "gpt-5.5",
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
    }),
  ),
);

/** The box's Codex also runs `gpt-5.5-hidden`, which its settings hide, and a workspace model. */
const workspaceOnlyModel = "codex-folder-model";
const boxCodexWider: ServerProvider = {
  ...boxCodex,
  models: [...boxCodex.models, describedModel("gpt-5.5-hidden", codexEfforts)],
  workspaceSnapshots: [
    {
      cwd: "/srv/app",
      checkedAt: "2026-09-13T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        ...boxCodex.models,
        describedModel("gpt-5.5-hidden", codexEfforts),
        describedModel(workspaceOnlyModel, codexEfforts),
      ],
    },
  ],
};

// Names that box's lists and searches leave out still run there, as upstream forwards them.
it.effect.each(["gpt-5.5-hidden", workspaceOnlyModel])(
  "a linked model that only the box's own launch accepts is forwarded unchanged: %s",
  (model) =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const { thread, delegate } = yield* linkedLaptop({
          policy: true,
          providers: [boxCodexWider],
          hiddenModels: { [instanceId]: ["gpt-5.5-hidden"] },
        });
        const result = yield* delegate({ providerInstanceId: instanceId, model });
        expect(result.isError, result.text).toBe(false);
        expect(capabilityReads(forwarded)).toEqual([
          "orchestrator_capabilities",
          `orchestrator_capabilities search=${model}`,
        ]);
        expect(result.reply?.dispatch).toEqual({
          model,
          effort: null,
          effortSource: "provider-default",
        });
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId,
          model,
        });
      }),
    ),
);

it.effect("a linked policy model the box hides still gets its row, with nothing offered", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        hiddenModels: { [instanceId]: [solModel] },
      });
      const omitted = yield* delegate({ providerInstanceId: instanceId, model: solModel });
      expect(omitted.failure).toMatchObject({
        code: "invalid_request",
        message: `${solModel} cannot run at reasoningEffort "ultra" on ${instanceId}; its model list does not offer it.`,
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(0);

      const ultra = yield* delegate({
        providerInstanceId: instanceId,
        model: solModel,
        options: [reasoningEffort("ultra")],
      });
      expect(ultra.isError, ultra.text).toBe(false);
      expect(ultra.reply?.dispatch).toEqual({
        model: solModel,
        effort: reasoningEffort("ultra"),
        effortSource: "explicit",
      });
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId,
        model: solModel,
        options: [reasoningEffort("ultra")],
      });
    }),
  ),
);

it.effect("a linked exact id is found past eight other matches of its search", () =>
  recordingForwarded(() =>
    Effect.gen(function* () {
      const legacy = (slug: string) => ({ ...describedModel(slug, codexEfforts), isLegacy: true });
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        providers: [
          {
            ...boxCodex,
            models: [
              ...Array.from({ length: 9 }, (_, index) => legacy(`${solModel}-preview-${index}`)),
              legacy(solModel),
              describedModel(astraModel, codexEfforts),
            ],
          },
        ],
      });
      const result = yield* delegate({ providerInstanceId: instanceId, model: solModel });
      expect(result.isError, result.text).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
        reasoningEffort("ultra"),
      ]);
    }),
  ),
);

it.effect("a linked legacy effort=ultracode is recorded as the xhigh the box runs", () =>
  recordingForwarded(() =>
    Effect.gen(function* () {
      const { thread, delegate } = yield* linkedLaptop({
        policy: true,
        providers: [
          {
            ...boxClaude,
            models: [
              describedModel(opusModel, [
                selectOption("effort", ["low", "medium", "high", "xhigh"]),
                { id: "ultracode", label: "Ultracode", type: "boolean" },
              ]),
            ],
          },
        ],
      });
      const result = yield* delegate({
        providerInstanceId: boxClaude.instanceId,
        model: opusModel,
        options: [{ id: "effort", value: "ultracode" }],
      });
      expect(result.isError, result.text).toBe(false);
      expect(result.reply?.dispatch).toEqual({
        model: opusModel,
        effort: { id: "effort", value: "xhigh" },
        effortSource: "explicit",
      });
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
        { id: "effort", value: "xhigh" },
        { id: "ultracode", value: true },
      ]);
    }),
  ),
);

it.effect("a linked Opus whose effort there lacks the default gets none, with one warning", () => {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel !== "Warn") return;
    warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  return recordingForwarded(() =>
    Effect.gen(function* () {
      const { thread, delegate } = yield* linkedLaptop({ policy: true });
      const result = yield* delegate({
        providerInstanceId: boxClaude.instanceId,
        model: opusModel,
      });
      expect(result.isError, result.text).toBe(false);
      expect(result.reply?.dispatch).toEqual({
        model: opusModel,
        effort: null,
        effortSource: "provider-default",
      });
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
        instanceId: boxClaude.instanceId,
        model: opusModel,
      });
      expect(warnings.filter((warning) => warning.includes(opusModel))).toEqual([
        `${opusModel} on ${boxClaude.instanceId} does not offer effort "high"; it runs at the provider's default effort.`,
      ]);
    }),
  ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});

it.effect("a linked call naming another instance with no model still needs target.model", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { delegate } = yield* linkedLaptop({ policy: true });
      const result = yield* delegate({ providerInstanceId: boxClaude.instanceId });
      expect(result.failure).toMatchObject({
        code: "target_required",
        message: `Pass target.model from orchestrator_capabilities with this environmentId. Choices for ${boxClaude.instanceId}: claude-sonnet-4-6, ${opusModel}.`,
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(0);
    }),
  ),
);

it.effect("a linked retry after a policy edit replays the recorded task without a launch", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { thread, a, delegate, writePolicy } = yield* linkedLaptop({ policy: true });
      const sol = { providerInstanceId: instanceId, model: solModel };
      const first = yield* delegate(sol, "sol-once");
      expect(first.isError, first.text).toBe(false);

      // Sol now needs an explicit effort, so a new task with none is refused...
      yield* writePolicy((raw) => {
        editRow(raw, solModel, { defaultEffort: null, requireExplicitEffort: true });
        delete raw.models[solModel]!.lockedEffort;
      });
      const fresh = yield* delegate(sol, "sol-fresh");
      expect(fresh.failure?.message).toBe(
        'gpt-6.2-sol needs an explicit target.options.reasoningEffort: one of "ultra".',
      );

      // ...while a retry of the first replays the task accepted then.
      const retried = yield* delegate(sol, "sol-once");
      expect(retried.isError, retried.text).toBe(false);
      expect(retried.reply?.taskId).toBe(first.reply?.taskId);
      expect(retried.reply?.dispatch).toEqual({
        model: solModel,
        effort: reasoningEffort("ultra"),
        effortSource: "policy-default",
      });
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
      expect(yield* Ref.get(thread.launches)).toHaveLength(1);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
    }),
  ),
);

it.effect("a linked retry replays only in the environment that took the task", () =>
  recordingForwarded(() =>
    Effect.gen(function* () {
      const { thread, a, b, delegate, policyPath } = yield* linkedLaptop({ policy: true });
      const desk = descriptorOf("environment-desk", "Desk", { runScopedThreadWait: true });
      const deskThread = yield* makeBoxThread;
      yield* Ref.set(deskThread.providers, [boxCodex]);
      const deskServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const served = yield* servePeer(desk, boxToolkitLayer(deskThread)).pipe(
        Effect.provide(deskServer),
      );
      yield* linkTo(a.links, served, "full-access");
      yield* Ref.set(served.bearers, []);

      const sol = { providerInstanceId: instanceId, model: solModel };
      const first = yield* delegate(sol, "once");
      expect(first.isError, first.text).toBe(false);
      const reuseAtDesk = Effect.gen(function* () {
        const reused = yield* delegate({ ...sol, environmentId: desk.environmentId }, "once");
        expect(reused.failure, reused.text).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("clientRequestId"),
        });
        expect(yield* Ref.get(served.bearers)).toEqual([]);
      });
      yield* reuseAtDesk;
      yield* (yield* FileSystem.FileSystem).remove(policyPath);
      yield* reuseAtDesk;

      // Linking again gives the box a new session, under which the same key names a new launch.
      yield* linkTo(a.links, b, "full-access");
      const retried = yield* delegate(sol, "once");
      expect(retried.isError, retried.text).toBe(false);
      expect(retried.reply?.taskId).toBe(first.reply?.taskId);
      expect(new Set(yield* Ref.get(thread.launches)).size).toBe(1);
      expect((yield* delegate(sol, "new")).failure?.message).toContain("fail-closed");
    }),
  ),
);

it.effect(
  "a linked call under a policy is refused when that environment's models cannot be read",
  () =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const { delegate } = yield* linkedLaptop({ policy: true, providers: "unreadable" });
        const result = yield* delegate({ providerInstanceId: instanceId, model: solModel });
        expect(result.failure?.code).toBe("invalid_request");
        expect(result.failure?.message).toMatch(
          /^Cannot check this task against the dispatch policy: orchestrator_capabilities in Box failed: ./,
        );
        expect(count(forwarded, "t3_thread_launch")).toBe(0);
      }),
    ),
);

it.effect("with no policy here, a linked call checks quota and preserves inherited effort", () =>
  recordingForwarded((forwarded) =>
    Effect.gen(function* () {
      const { delegate } = yield* linkedLaptop({
        policy: false,
        parentSelection: { ...modelSelection, options: [reasoningEffort("medium")] },
        providers: [boxClaude],
      });
      const result = yield* delegate({});
      expect(result.isError, result.text).toBe(false);
      expect(forwarded[0]).toBe("orchestrator_capabilities");
      expect(count(forwarded, "orchestrator_capabilities")).toBe(1);
      expect(count(forwarded, "t3_thread_launch")).toBe(1);
      expect(result.reply?.dispatch).toEqual({
        model: "gpt-5.4",
        effort: reasoningEffort("medium"),
        effortSource: "inherited",
      });
    }),
  ),
);

it.effect.each([
  {
    policy: false,
    driver: "opencode",
    blocked: "opencode-go/a",
    sibling: "opencode/b",
    id: "go_monthly",
  },
  {
    policy: true,
    driver: "antigravity",
    blocked: "gemini-probe",
    sibling: "claude-probe",
    id: "gemini-weekly",
  },
])(
  "checks linked $driver model quotas before forwarding (policy: $policy)",
  ({ policy, driver, blocked, sibling, id }) =>
    recordingForwarded((forwarded) =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make(driver);
        const window = { id, label: "Budget", kind: "weekly" as const, usedPercent: 100 };
        const provider: ServerProvider = {
          ...boxClaude,
          driver: ProviderDriverKind.make(driver),
          instanceId: providerInstanceId,
          models: [
            { ...describedModel(blocked, []), aliases: ["spent"] },
            describedModel(sibling, []),
          ],
          usageLimits: {
            checkedAt: boxClaude.checkedAt,
            windows: [window, { ...window, id: "budget", modelIds: [sibling], usedPercent: 20 }],
          },
        };
        const alternate = {
          ...provider,
          instanceId: ProviderInstanceId.make("other"),
          usageLimits: { checkedAt: boxClaude.checkedAt, windows: [] },
        };
        const { thread, delegate, a } = yield* linkedLaptop({
          policy,
          providers: [provider, alternate],
        });
        for (const target of [
          { providerInstanceId, model: blocked },
          { providerInstanceId, model: "SPENT" },
          { driverKind: driver, model: blocked },
        ]) {
          const result = yield* delegate(target);
          expect(count(forwarded, "t3_thread_launch")).toBe(0);
          expect(result.failure).toMatchObject({
            code: "provider_unavailable",
            message: `${driver} (${target.model}) quota out.`,
          });
        }
        expect(yield* Ref.get(thread.launches)).toHaveLength(0);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          0,
        );
        const target = { driverKind: driver, model: sibling };
        const first = yield* delegate(target, "once");
        expect(first.isError, first.text).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toMatchObject({
          instanceId: providerInstanceId,
          model: sibling,
        });
        yield* Ref.set(thread.providers, [
          {
            ...provider,
            usageLimits: { checkedAt: boxClaude.checkedAt, windows: [{ ...window, id: "shared" }] },
          },
          alternate,
        ]);
        const refused = yield* delegate(target, "fresh");
        expect(refused.failure).toMatchObject({
          code: "provider_unavailable",
          message: `${driver} (${sibling}) quota out.`,
        });
        expect(count(forwarded, "t3_thread_launch")).toBe(1);
        const replay = yield* delegate(target, "once");
        expect(replay.isError, replay.text).toBe(false);
        expect(replay.reply?.taskId).toBe(first.reply?.taskId);
        expect(count(forwarded, "t3_thread_launch")).toBe(1);
      }),
    ),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, a, offers } = yield* setupDelegation();

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({
        status: "cancelled",
        completionDelivery: { state: "disposed" },
      });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      expect(yield* SubscriptionRef.get(offers)).toHaveLength(0);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation();

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports the failed remote run's error instead of its earlier reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: error,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: error,
        latestTerminalStatus: "failed",
        latestTerminalSummary: null,
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
          // Only the newest page carries whole texts; a result further back is read on its own.
          for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
          const cursors = pages.map((read) => read.beforePosition ?? -1);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
          if (scenario === "tail-error") expect(pages).toHaveLength(1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const refusals = {
  "older-peer":
    "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
  "oldest-peer":
    "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
};

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "late-item",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "interrupted",
  "older-peer",
  "oldest-peer",
] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
  Effect.gen(function* () {
    const refusal =
      scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
      input.beforePosition === undefined ? undefined : refusal,
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: "assistant_message",
          }));
        const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
        const timeline: Array<TimelineEntry> = [
          ...history(150, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          // One full page, so the reply is the first item of the next.
          ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
        const changed =
          scenario === "growing"
            ? [...timeline, ...history(101, boxLaterRunId, "growth")]
            : scenario === "shrinking"
              ? timeline.slice(0, 151)
              : scenario === "late-item"
                ? [...history(1, boxRunId, "late"), ...timeline]
                : undefined;
        if (changed !== undefined) {
          yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeNextPage,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status = scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:next-page"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        const cursors = pages.map((read) => read.beforePosition);
        expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
        if (last) expect(pages).toHaveLength(1);
        if (refusal !== undefined) {
          // Asked once, then scanned from the start with the cursor every peer accepts.
          expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
          expect(pages.at(1)?.afterPosition).toBe(0);
        }
        // Positions that moved between two pages start the read over.
        const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
        expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
        const refills = reads.filter((read) => read.itemId !== undefined);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(task?.completionDelivery?.state).toBe("claimed");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { database, a } = yield* setupDelegation();

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { first: "finished", status: "running" },
  { first: "still runs", mode: "queue", status: "pending" },
  { first: "is stopped for it", mode: "restart", status: "running" },
] as const)("a parent whose own run ended hears a follow-up to a task that $first", (row) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      const finishFirst = Effect.gen(function* () {
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ result: "All green." });
      });
      if (row.first === "finished") yield* finishFirst;

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const send = a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
        ...("mode" in row ? { mode: row.mode } : {}),
      });
      const sent = yield* send;
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      // A restart that joins a run which already has its task makes no second one.
      if (row.first === "is stopped for it") {
        expect((yield* send).structuredContent).toMatchObject({ taskId: followUp.taskId });
      }
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: row.status,
      });
      if (row.first !== "finished") {
        yield* finishFirst;
        // The box's fake ends a queued run only as part of a later turn.
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
      }

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? [])).toEqual([
        delegated.taskId,
        followUp.taskId,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, database, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      const now = yield* DateTime.now;
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === parentRunId)!;
      const oldRunId = RunId.make("run:laptop-parent:old");
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-old-run"),
        events: [
          {
            id: EventId.make("event:seed-old-run:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: oldRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              id: oldRunId,
              ordinal: run.ordinal + 1,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toHaveProperty("taskId");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const { thread, b, a } = yield* setupDelegation({ startRemote: true });
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, delegated, started, queued, remoteThreadId, send };
});

type Laptop = Effect.Success<ReturnType<typeof makeLaptop>>;

const endedRun = (run: OrchestrationV2Run, now: DateTime.Utc) =>
  ({
    id: EventId.make(`event:ended:${run.id}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", startedAt: now, completedAt: now },
  }) as const;

/** Opens a question card on the run there: a `live` one holds its turn, a `message` one does not. */
const askThere = Effect.fnUntraced(function* (
  laptopEnv: Laptop,
  threadId: ThreadId,
  type: "live" | "message",
  thenEnds = false,
) {
  const run = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const request = {
    id: RuntimeRequestId.make("request:node-version"),
    nodeId: run.rootNodeId!,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability:
      type === "live"
        ? { type, providerSessionId: ProviderSessionId.make("session:box") }
        : { type },
    createdAt: now,
    resolvedAt: null,
  } as const;
  const event = {
    id: EventId.make("event:question"),
    type: "runtime-request.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: request,
  } as const;
  yield* laptopEnv.sink.write({
    events: [
      {
        id: EventId.make("event:question-item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:node-version"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId: request.id,
          questions: [
            {
              id: "node",
              header: "Node",
              question: "Which Node version?",
              options: [{ label: "24", description: "LTS" }],
            },
          ],
        },
      },
      event,
      ...(thenEnds ? [endedRun(run, now)] : []),
    ],
  });
  return { request, event, now };
});

/** Waits until the run that carries this question's notice here has `status`. */
const noticeRun = (
  laptopEnv: Laptop,
  requestId: RuntimeRequestId,
  status: OrchestrationV2Run["status"],
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
    })
    .pipe(
      Stream.filter(
        ({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.userMessageId?.endsWith(requestId) === true &&
          event.payload.status === status,
      ),
      Stream.runHead,
    );

const answerThere = (laptopEnv: Laptop, threadId: ThreadId, requestId: RuntimeRequestId) =>
  laptopEnv.call("t3_pending_request", {
    action: "respond",
    environmentId: box.environmentId,
    threadId,
    requestId,
    answers: { node: "24" },
  });

it.effect.each(["live", "message"] as const)("a linked %s question wakes its parent once", (type) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const { request, event, now } = yield* askThere(a, remoteThreadId, type);
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      if (type === "live") {
        yield* a.sink.write({
          events: [
            {
              ...event,
              id: EventId.make("event:answered"),
              payload: { ...request, status: "resolved", resolvedAt: now },
            },
          ],
        });
      } else {
        // Its task is still open and waits for the run the answer queues, so no other task does.
        const answered = yield* answerThere(a, remoteThreadId, request.id);
        expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
        expect(answered.structuredContent).not.toHaveProperty("taskId");
      }
      yield* noticeRun(a, request.id, "cancelled");
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents).toHaveLength(2);
      const task = parent.subagents.find((candidate) => candidate.id === started);
      expect(task).not.toHaveProperty("openQuestionRequestIds");
      expect(task?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["busy", "answering just then"] as const)(
  "a card open when its linked task ends goes with the result of a parent that is %s",
  (parentIs) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const endRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
          const { runs } = yield* a.orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          const run = runs.find((candidate) => candidate.id === runId)!;
          yield* a.sink.write({ events: [endedRun(run, now)] });
        });
        const boxRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        // The busy parent already has the card's notice queued. The other hears of it only with
        // the result.
        const busy = parentIs === "busy";
        // Answers after the wait there has the result, before that reaches this side.
        const decided = yield* Deferred.make<void>();
        const early = yield* Effect.forkScoped(
          Deferred.await(decided).pipe(
            Effect.andThen(
              answerThere(a, remoteThreadId, RuntimeRequestId.make("request:node-version")),
            ),
          ),
        );
        const { delegatedTaskResultPending } = a.orchestrator;
        if (!busy)
          vi.spyOn(a.orchestrator, "delegatedTaskResultPending").mockImplementationOnce((...args) =>
            delegatedTaskResultPending(...args).pipe(
              Effect.tap(() => Deferred.succeed(decided, undefined)),
              Effect.tap(() => Fiber.await(early)),
            ),
          );
        const { request } = yield* askThere(a, remoteThreadId, "message", !busy);
        if (busy) {
          yield* noticeRun(a, request.id, "queued");
          yield* endRun(remoteThreadId, boxRun.id);
        }
        const asked = yield* taskResult(a, started);
        const notices = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.filter(
          (run) => run.userMessageId?.endsWith(request.id),
        );
        expect(notices.map((run) => run.status)).toEqual(busy ? ["cancelled"] : []);
        expect(asked).toMatchObject({
          status: "completed",
          openQuestionRequestIds: [request.id],
        });

        // An answer goes once, so a refused write and then a failed read must not lose its task.
        if (busy) {
          const { dispatch } = a.orchestrator;
          let refused = false;
          vi.spyOn(a.orchestrator, "dispatch").mockImplementation((command) => {
            if (refused || command.type !== "delegated_task.remote.request")
              return dispatch(command);
            refused = true;
            vi.spyOn(a.orchestrator, "getThreadRecords").mockReturnValueOnce(
              Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
            );
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              }),
            );
          });
        }
        // The answer starts more work there, so it is a new task. It can only be sent once.
        const answered = yield* busy
          ? answerThere(a, remoteThreadId, request.id)
          : Fiber.join(early);
        expect(answered.isError, JSON.stringify(answered.content)).toBe(false);
        expect((yield* answerThere(a, remoteThreadId, request.id)).isError).toBe(true);
        const answerRun = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs.at(-1)!;
        const { id: taskId } = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filterMap(({ event }) =>
              event.type === "subagent.updated" && event.payload.remoteChild?.runId === answerRun.id
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        // Its task was still open here when that answer came back, so the reply could not name it.
        expect(answered.structuredContent).toEqual({
          sequence: expect.any(Number),
          ...(busy ? { taskId } : {}),
        });
        const { subagents } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(subagents).toHaveLength(3);
        expect(subagents.find((task) => task.id === taskId)).toMatchObject({
          remoteChild: { threadId: remoteThreadId },
          prompt: "Which Node version?\n24",
          status: "running",
        });
        yield* endRun(remoteThreadId, answerRun.id);
        const ended = yield* taskResult(a, taskId);
        expect(ended).toMatchObject({ status: "completed" });
        expect(ended).not.toHaveProperty("openQuestionRequestIds");
        const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? [])).toContain(
          taskId,
        );
        // A parent that reads the result itself is told of the card too.
        const [left, none] = yield* Effect.forEach([started, taskId], (id) =>
          a.call("task_status", { taskId: id }),
        );
        expect(left?.structuredContent).toMatchObject({
          next: expect.stringContaining(request.id),
        });
        expect(none?.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(
      Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.forever),
      Effect.provide(NodeHttpServer.layerTest),
    ),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued" });

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, delegated, queued } = yield* followUpsBehindEachOther();
      const taskOf = (taskId: NodeId | undefined) =>
        a.orchestrator
          .getThreadProjection(parentThreadId)
          .pipe(Effect.map(({ subagents }) => subagents.find((task) => task.id === taskId)));
      expect((yield* taskOf(queued))?.status).toBe("pending");

      yield* Deferred.succeed(thread.queuedStarted, "started");
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect((yield* taskOf(queued))?.status).toBe("running");
      // The launch with no policy here still records how its model and effort were chosen.
      expect((yield* taskOf(delegated.taskId))?.dispatch).toEqual({
        model: "gpt-5.4",
        effort: null,
        effortSource: "provider-default",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there reads as queued here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther(true, true);
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued", workState: "working" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const boxFullClaude: ServerProvider = {
  ...boxClaude,
  models: [
    ...boxClaude.models,
    describedModel(opusModel, [
      selectOption("effort", ["low", "medium", "high", "xhigh"]),
      { id: "ultracode", label: "Ultracode", type: "boolean" },
    ]),
  ],
};

it.effect(
  "sender without policy + receiver with policy reconciles fills, replays after tightening, and refuses bad launches",
  () =>
    recordingForwarded(() =>
      Effect.gen(function* () {
        const { thread, a, delegate, writeBoxPolicy } = yield* linkedLaptop({
          policy: false,
          boxPolicy: true,
          providers: [boxCodex, boxFullClaude],
        });

        // Sol medium and Astra omitted are refused by Receiver before launch.
        const badSol = yield* delegate({
          providerInstanceId: instanceId,
          model: solModel,
          options: [reasoningEffort("medium")],
        });
        expect(badSol.failure).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(
            'modelSelection.options with { id: "reasoningEffort", value: "ultra" }',
          ),
        });
        const badAstra = yield* delegate({
          providerInstanceId: instanceId,
          model: astraModel,
        });
        expect(badAstra.failure).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(
            "needs an explicit reasoningEffort in modelSelection.options",
          ),
        });
        expect(yield* Ref.get(thread.launches)).toEqual([]);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);

        // Omitted Sol receives Receiver fill and reconciles dispatch truthfully.
        const sol = yield* delegate(
          { providerInstanceId: instanceId, model: solModel },
          "box-sol-1",
        );
        expect(sol.isError, sol.text).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
          instanceId,
          model: solModel,
          options: [reasoningEffort("ultra")],
        });
        expect(sol.reply?.dispatch).toEqual({
          model: solModel,
          effort: reasoningEffort("ultra"),
          effortSource: "policy-default",
        });

        // Receiver tightens Sol to require explicit effort; retry replays original taskId/modelSelection/dispatch.
        yield* writeBoxPolicy((raw) => {
          editRow(raw, solModel, { defaultEffort: null, requireExplicitEffort: true });
          delete raw.models[solModel]!.lockedEffort;
        });
        const solReplay = yield* delegate(
          { providerInstanceId: instanceId, model: solModel },
          "box-sol-1",
        );
        expect(solReplay.isError, solReplay.text).toBe(false);
        expect(solReplay.reply?.taskId).toBe(sol.reply?.taskId);
        expect(solReplay.reply?.dispatch).toEqual({
          model: solModel,
          effort: reasoningEffort("ultra"),
          effortSource: "policy-default",
        });
        expect(new Set(yield* Ref.get(thread.launches)).size).toBe(1);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        // Omitted Opus receives Receiver high fill and records matching dispatch.
        const opus = yield* delegate(
          { providerInstanceId: boxClaude.instanceId, model: opusModel },
          "box-opus-1",
        );
        expect(opus.isError, opus.text).toBe(false);
        expect(opus.reply?.dispatch).toEqual({
          model: opusModel,
          effort: { id: "effort", value: "high" },
          effortSource: "policy-default",
        });
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
          { id: "effort", value: "high" },
        ]);
      }),
    ),
);

it.effect(
  "sender without policy + legacy Claude effort=ultracode reconciles receiver xhigh+ultracode preserving explicit provenance",
  () =>
    recordingForwarded(() =>
      Effect.gen(function* () {
        const { thread, a, delegate } = yield* linkedLaptop({
          policy: false,
          boxPolicy: true,
          providers: [boxCodex, boxFullClaude],
        });
        const result = yield* delegate(
          {
            providerInstanceId: boxClaude.instanceId,
            model: opusModel,
            options: [{ id: "effort", value: "ultracode" }],
          },
          "legacy-ultracode-1",
        );
        expect(result.isError, result.text).toBe(false);
        expect(result.reply?.dispatch).toEqual({
          model: opusModel,
          effort: { id: "effort", value: "xhigh" },
          effortSource: "explicit",
        });
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ]);
        expect(yield* Ref.get(thread.launches)).toHaveLength(1);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ),
);

it.effect(
  "genuinely incompatible post-launch response rejects without recording dishonest receipt and stops remote child",
  () =>
    recordingForwarded(() =>
      Effect.gen(function* () {
        const { thread, a, delegate } = yield* linkedLaptop({
          policy: true,
          boxPolicy: true,
          providers: [boxCodex, boxFullClaude],
        });
        yield* Ref.set(thread.overrideLaunchedModelSelection, {
          instanceId,
          model: astraModel,
          options: [reasoningEffort("low")],
        });
        const result = yield* delegate({
          providerInstanceId: instanceId,
          model: astraModel,
          options: [reasoningEffort("high")],
        });
        expect(result.failure).toMatchObject({
          code: "invalid_request",
        });
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
        expect(yield* Ref.get(thread.interrupted)).toBeGreaterThanOrEqual(1);
        expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
      }),
    ),
);

it.effect(
  "conflicting sender and receiver policies fail before launch with zero remote threads and zero subagents",
  () =>
    recordingForwarded(() =>
      Effect.gen(function* () {
        const { thread, a, delegate, writeBoxPolicy } = yield* linkedLaptop({
          policy: true,
          boxPolicy: true,
          providers: [boxCodex, boxFullClaude],
        });
        yield* writeBoxPolicy((raw) => {
          editRow(raw, opusModel, {
            defaultEffort: "xhigh",
            lockedEffort: "xhigh",
            allowedEfforts: ["xhigh"],
          });
        });
        const result = yield* delegate({
          providerInstanceId: boxClaude.instanceId,
          model: opusModel,
        });
        expect(result.failure).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining('claude-opus-5-5 runs only at effort "xhigh"'),
        });
        expect(yield* Ref.get(thread.launches)).toEqual([]);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      }),
    ),
);

it.effect(
  "forwarded t3_thread_launch strips workflowRun for thread agents and outside clients so receiver enforces policy",
  () =>
    recordingForwarded(() =>
      Effect.gen(function* () {
        const { thread, a } = yield* linkedLaptop({
          policy: false,
          boxPolicy: true,
          providers: [boxCodex, boxFullClaude],
        });
        const workflowRun = {
          environmentId: laptop.environmentId,
          runId: "spoof-run",
          workflow: "spoof",
          step: "step-1",
        };
        const outsideClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:outside-1",
          thread: undefined,
          client: {
            sessionId: "outside-1",
            label: "Outside CLI",
            access: "full-access",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        for (const [label, scope] of [
          ["thread agent", parentScope],
          ["outside client", outsideClientScope],
        ] as const) {
          const refused = yield* a.call(
            "t3_thread_launch",
            {
              environmentId: box.environmentId,
              projectId: boxProject,
              title: `Spoofed ${label}`,
              modelSelection: {
                instanceId,
                model: solModel,
                options: [reasoningEffort("medium")],
              },
              workflowRun,
            },
            scope,
          );
          expect(refused.isError, label).toBe(true);
          expect(JSON.parse((refused.content[0] as { readonly text: string }).text)).toMatchObject({
            code: "invalid_request",
          });
        }
        expect(yield* Ref.get(thread.launches)).toEqual([]);

        // Accepted forwarded launch also arrives with workflowRun stripped.
        const accepted = yield* a.call(
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Legit forwarded launch",
            modelSelection: { instanceId, model: solModel },
            workflowRun,
          },
          outsideClientScope,
        );
        expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual([
          reasoningEffort("ultra"),
        ]);
        expect(yield* Ref.get(thread.workflowRun)).toBeNull();
      }),
    ),
);

it.effect("delegations stay in the peer project root unless worktree isolation is asked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-delegation-repo-",
      });
      const runGit = (args: ReadonlyArray<string>) =>
        spawner
          .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
          .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
      yield* runGit(["init", "-b", "main"]);
      yield* runGit([
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ]);
      // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
      const { thread, a } = yield* setupDelegation({
        box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
      });
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };

      const shared = yield* a.call("delegate_task", {
        task: "Inspect the repo in place.",
        target,
        isolation: "shared",
        clientRequestId: "shared",
      });
      expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const omitted = yield* a.call("delegate_task", {
        task: "Inspect the repo with default isolation.",
        target,
        clientRequestId: "omitted",
      });
      expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const worktree = yield* a.call("delegate_task", {
        task: "Edit in a separate worktree.",
        target,
        isolation: "worktree",
        clientRequestId: "worktree",
      });
      expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
        type: "worktree",
        startFromOrigin: true,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
