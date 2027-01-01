import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  cwdHasGitRemote,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  ANTIGRAVITY_INTERROGATE_VIOLATION_WARNING,
  isInterrogateMode,
  makeAntigravityInterrogateTracker,
} from "../../jeongu/interrogatePolicy.ts";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  applyAntigravityThinkingLevel,
  buildAntigravityPrompt,
  legacyAntigravityFamily,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  makeAntigravitySubagentTranscriptBatch,
  readAntigravityBackgroundTaskToolCallId,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { antigravitySessionBelongsToOtherWorkspace } from "../../provider/acp/AntigravitySessionFiles.ts";
import {
  antigravitySteerWasRead,
  readAntigravityCompactionStep,
  readAntigravityTurnUsage,
  watchAntigravityPromptOutcome,
} from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravityChildToolSessionId,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityForwardedChildToolUpdate,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import {
  antigravityPromptFailure,
  diagnoseAntigravityExit,
} from "../../provider/acp/AntigravityPromptFailure.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

import { AntigravityProviderCapabilities } from "../../provider/acp/AntigravityConfig.ts";

const ANTIGRAVITY_IDLE_TIMEOUT_MS = 30 * 60_000;
const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
// Updates agy sends only once it works on a prompt, unlike session metadata.
const ANTIGRAVITY_PROMPT_ACTIVITY: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);
// Built-in agy slash commands neutralized inside `<assistant_citations>` before session commands arrive.
const ANTIGRAVITY_BUILTIN_SLASH_COMMANDS = [
  "goal",
  "swarm",
  "teamwork",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "learn",
  "boost",
  "logout",
];

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterRuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly profileMcpLogFile?: string;
};

// A child transcript can still encode the thinking level in the model ID.
function subagentModelSelection(
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): ModelSelection | undefined {
  const listed = models.map(({ slug }) => slug);
  if (listed.includes(model)) return;
  const family = legacyAntigravityFamily(listed, model);
  if (!family) return;
  const level = model.slice(family.length + 1);
  const thinking = models
    .find(({ slug }) => slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (option) =>
        option.type === "select" &&
        option.role === "reasoning" &&
        option.options.some(({ id }) => id === level),
    );
  if (!thinking) return;
  return { instanceId, model: family, options: [{ id: thinking.id, value: level }] };
}

// Between replies agy's context otherwise only grows.
const COMPACTED_USAGE_RATIO = 0.7;

export interface AntigravityAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly environment?: NodeJS.ProcessEnv;
  readonly makeRuntime: (input: AntigravityAdapterRuntimeInput) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"] & {
      /** The log agy writes, when it joined a process that was started with another one. */
      readonly profileMcpLogFile?: string | undefined;
    },
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterFlavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterFlavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly peerLinks?: Option.Option<PeerLinks.PeerLinks["Service"]>;
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterOptions & AntigravityFlavorServices,
): AcpAdapterFlavor {
  const { profileDirectory } = options;
  const interrogateByThread = new Map<string, boolean>();
  const antigravityClientFileRoots = (cwd: string | null, extraRoots: ReadonlyArray<string>) => [
    ...(cwd === null ? [] : [cwd]),
    ...extraRoots,
    options.host.paths.attachmentsDir,
  ];
  const makeRuntime = Effect.fn("AntigravityAdapter.makeRuntime")(
    function* (input: AcpAdapterRuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const threadId = (yield* AgentScopeThreadId) ?? input.processEnvironment?.T3CODE_THREAD_ID;
      const initialInterrogate = isInterrogateMode(input.runtimePolicy?.interactionMode);
      const newLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-t3-${yield* options.random.uuidV4()}.log`,
            );
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      const gitHasRemote = yield* cwdHasGitRemote(input.runtimePolicy).pipe(
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      );
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            // The Interrogate guard blocks edits without it, and a thread may have no T3 MCP session.
            ...(threadId === undefined
              ? {}
              : {
                  processEnvironment: { ...input.processEnvironment, T3CODE_THREAD_ID: threadId },
                }),
            ...(newLogFile === undefined ? {} : { profileMcpLogFile: newLogFile }),
            clientFileReads: true,
            ...(gitHasRemote
              ? { sessionSystemPromptAppend: PULL_REQUEST_LINKING_INSTRUCTIONS }
              : {}),
            eagerMcpServers: ["t3-code"],
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      const profileMcpLogFile = runtime.profileMcpLogFile ?? newLogFile;
      const prompt: typeof runtime.prompt = (...args) =>
        runtime.prompt(...args).pipe(
          Effect.catchTags({
            AcpProcessExitedError: (error) =>
              diagnoseAntigravityExit(error, profileMcpLogFile).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              ),
          }),
        );
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      const interrogateTracker = makeAntigravityInterrogateTracker();
      // agy compacts without saying so. A drop in usage only prompts the check of its own log.
      const contextBySession = new Map<string, { used: number; compactionStep: number }>();
      const confirmCompaction = Effect.fn("AntigravityAdapter.confirmCompaction")(function* ({
        sessionId,
        update,
      }: EffectAcpSchema.SessionNotification) {
        if (update.sessionUpdate !== "usage_update" || profileDirectory === undefined) return;
        const previous = contextBySession.get(sessionId);
        if (previous !== undefined && update.used >= previous.used * COMPACTED_USAGE_RATIO) {
          previous.used = update.used;
          return;
        }
        const compactionStep = yield* readAntigravityCompactionStep(profileDirectory, sessionId);
        // A new session reports usage before it has a log, so the next report reads again.
        if (compactionStep === undefined) return;
        contextBySession.set(sessionId, { used: update.used, compactionStep });
        if (previous === undefined || compactionStep <= previous.compactionStep) return;
        return {
          sessionId,
          update: {
            sessionUpdate: "compaction_update",
            compactionId: `step-${compactionStep}`,
            status: "completed",
          },
        } satisfies EffectAcpSchema.SessionNotification;
      });
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      const startOrder = yield* Semaphore.make(1);
      let startupActivity: Deferred.Deferred<void> | undefined;
      let startupDone = false;
      let cancels = 0;
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      const cancelRuntime = Effect.suspend(() => {
        cancels += 1;
        return stopProfileMcpWait === undefined
          ? Effect.void
          : Deferred.succeed(stopProfileMcpWait, undefined);
      }).pipe(Effect.andThen(runtime.cancel));
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (
                  served === undefined ||
                  projectUpdate === undefined ||
                  antigravityChildToolSessionId(served.toolCallId, served.sessionId) !== undefined
                ) {
                  return Effect.void;
                }
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapter.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (startupDone || profileDirectory === undefined || profileMcpLogFile === undefined) {
            reads.reset();
            interrogateTracker.reset();
            return yield* prompt(payload, promptOptions);
          }
          // A steer sent while the first prompt starts up must reach agy after that prompt.
          const dispatched = promptOptions?.dispatched ?? (yield* Deferred.make<void>());
          const cancelsBefore = cancels;
          const sending = yield* startOrder.withPermit(
            Effect.gen(function* () {
              // Stop cancels a prompt that waited for its turn as well as the one ahead of it.
              if (cancels !== cancelsBefore) {
                return undefined;
              }
              if (!profileMcpChecked) {
                const stopped = yield* Deferred.make<void>();
                stopProfileMcpWait = stopped;
                const ready = yield* waitForAntigravityProfileMcpServers(
                  profileDirectory,
                  profileMcpLogFile,
                ).pipe(
                  Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                  Effect.provideService(Path.Path, options.path),
                  Effect.as(true),
                  Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
                  Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
                );
                if (!ready) {
                  // Stop came before the prompt reached agy, so its cancel had nothing to target.
                  return undefined;
                }
                profileMcpChecked = true;
              }
              reads.reset();
              interrogateTracker.reset();
              const first = startupDone ? undefined : yield* Deferred.make<void>();
              startupActivity = first;
              const sending = yield* prompt(payload, { ...promptOptions, dispatched }).pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              // agy takes concurrent prompts in any order, so a steer behind the first prompt
              // waits until agy works on it. Later prompts bypass the gate entirely.
              yield* Effect.raceFirst(
                Deferred.await(dispatched).pipe(
                  Effect.andThen(first === undefined ? Effect.void : Deferred.await(first)),
                ),
                Fiber.await(sending),
              );
              startupActivity = undefined;
              if (yield* Deferred.isDone(dispatched)) startupDone = true;
              return sending;
            }),
          );
          if (sending === undefined) return { stopReason: "cancelled" as const };
          return yield* Fiber.join(sending);
        }),
        cancel: cancelRuntime,
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            const started =
              startupActivity !== undefined &&
              ANTIGRAVITY_PROMPT_ACTIVITY.has(notification.update.sessionUpdate)
                ? Deferred.succeed(startupActivity, undefined)
                : Effect.void;
            // Read repair still tracks child file reads so their fs/read_text_file RPCs stay paired.
            const repaired = reads.repair(notification);
            if (isAntigravityForwardedChildToolUpdate(repaired)) return started;
            const interrogateActive =
              threadId === undefined
                ? initialInterrogate
                : (interrogateByThread.get(threadId) ?? initialInterrogate);
            const violation = interrogateTracker.observe(
              repaired.sessionId,
              repaired.update,
              interrogateActive,
            );
            const enforce =
              violation === undefined
                ? Effect.void
                : Effect.logWarning(ANTIGRAVITY_INTERROGATE_VIOLATION_WARNING, {
                    threadId: threadId ?? null,
                    toolCallId: violation.toolCallId,
                    toolName: violation.toolName,
                    status: violation.status,
                  }).pipe(
                    Effect.andThen(
                      violation.shouldCancel
                        ? cancelRuntime.pipe(
                            Effect.ignore,
                            Effect.forkIn(scope, { startImmediately: true }),
                            Effect.asVoid,
                          )
                        : Effect.void,
                    ),
                  );
            const update = plans(repaired);
            return started.pipe(
              Effect.andThen(enforce),
              Effect.andThen(
                update === undefined
                  ? Effect.void
                  : confirmCompaction(update).pipe(
                      Effect.flatMap((compaction) =>
                        updates.withPermit(
                          compaction === undefined
                            ? handler(update)
                            : Effect.andThen(handler(compaction), handler(update)),
                        ),
                      ),
                    ),
              ),
            );
          });
        },
        start: Effect.fn("AntigravityAdapter.start")(
          function* () {
            const { resumeSessionId } = input;
            if (
              resumeSessionId !== undefined &&
              profileDirectory !== undefined &&
              (yield* antigravitySessionBelongsToOtherWorkspace({
                profileDirectory,
                sessionId: resumeSessionId,
                cwd: input.cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                Effect.provideService(Path.Path, options.path),
              ))
            ) {
              // A failed resume makes the adapter start a fresh session with the thread's history.
              return yield* new EffectAcpErrors.AcpRequestError({
                code: -32602,
                method: "session/resume",
                errorMessage: "The Antigravity session belongs to another workspace.",
              });
            }
            return yield* runtime.start();
          },
          Effect.tap(
            (started) =>
              options.onSessionStarted?.(started, input.cwd, {
                resumed:
                  input.resumeSessionId !== undefined &&
                  started.sessionId === input.resumeSessionId,
              }) ?? Effect.void,
          ),
        ),
      } satisfies typeof runtime;
    },
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  const wrapSubagentTranscriptReader = (
    profileDir: string,
    reader: typeof readAntigravitySubagentTranscript,
  ): NonNullable<AcpAdapterFlavor["readSubagentTranscript"]> =>
    Effect.fn("AntigravityAdapter.readSubagentTranscript")(function* ({ sessionId, ...input }) {
      const transcript = yield* reader({
        ...input,
        profileDirectory: profileDir,
        rootSessionId: sessionId,
      });
      if (!transcript.model || !options.models) return transcript;
      return {
        ...transcript,
        modelSelection: subagentModelSelection(
          options.instanceId,
          yield* options.models,
          transcript.model,
        ),
      };
    });

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilities,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    neutralizeCitationSlashCommands: ANTIGRAVITY_BUILTIN_SLASH_COMMANDS,
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    hasPeerLinks: Effect.gen(function* () {
      const live = Option.orElse(
        yield* Effect.serviceOption(PeerLinks.PeerLinks),
        () => options.peerLinks ?? Option.none(),
      );
      if (Option.isNone(live)) return undefined;
      return yield* live.value.names.pipe(
        Effect.map((links) => links.length > 0),
        Effect.orElseSucceed(() => true),
      );
    }),
    // Antigravity freezes its toolbox per turn, so optional T3 tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    rewriteUserText: (text, turnInput) =>
      Effect.sync(() => {
        if (interrogateByThread.size > 1024) interrogateByThread.clear();
        interrogateByThread.set(
          turnInput.threadId,
          isInterrogateMode(turnInput.runtimePolicy.interactionMode),
        );
        return text;
      }),
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    idleTimeoutMs: ANTIGRAVITY_IDLE_TIMEOUT_MS,
    // agy auto-resumes interrupted sessions during startup before session/resume attaches T3 MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    ownedModelOptionIds: ["model"],
    applyModelSelection: Effect.fn("AntigravityAdapter.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      const appliedModel = yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
      yield* applyAntigravityThinkingLevel({
        runtime,
        modelSelection,
        appliedModel,
        models: yield* options.models ?? Effect.succeed([]),
      });
      return appliedModel;
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd, extraRoots) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          cwd,
          allowedRoots: antigravityClientFileRoots(cwd, extraRoots),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    promptFailure: antigravityPromptFailure,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId, turnStart),
          readTurnUsage: readAntigravityTurnUsage,
          steerWasRead: antigravitySteerWasRead,
          subagentsOutlivingPrompt: Effect.fn("AntigravityAdapter.subagentsOutlivingPrompt")(
            function* ({
              sessionId,
              nativeTaskIds,
              childSessionIds,
              parkedChildrenOnly,
              parkedTaskIds,
            }) {
              const { models, ...report } = yield* readAntigravityChildrenAtWork({
                profileDirectory,
                rootSessionId: sessionId,
                toolCallIds: nativeTaskIds,
                ...(childSessionIds === undefined ? {} : { childSessionIds }),
                ...(parkedChildrenOnly === undefined ? {} : { parkedChildrenOnly }),
                ...(parkedTaskIds === undefined ? {} : { parkedTaskIds }),
              });
              if (models === undefined) return report;
              const catalog = options.models === undefined ? [] : yield* options.models;
              return {
                ...report,
                models: new Map(
                  [...models].map(([taskId, model]) => [
                    taskId,
                    {
                      model,
                      modelSelection: subagentModelSelection(options.instanceId, catalog, model),
                    },
                  ]),
                ),
              };
            },
          ),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: sessionId }),
          readSubagentTranscript: wrapSubagentTranscriptReader(
            profileDirectory,
            readAntigravitySubagentTranscript,
          ),
          makeSubagentTranscriptBatch: () =>
            wrapSubagentTranscriptReader(
              profileDirectory,
              makeAntigravitySubagentTranscriptBatch(),
            ),
          hasPendingReply: (sessionId, promptSentAt) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
              promptSentAt,
            }),
          backgroundTaskToolCallId: (sessionId, taskId) =>
            readAntigravityBackgroundTaskToolCallId({ profileDirectory, sessionId, taskId }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory,
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({ profileDirectory, sessionId }),
        }),
  };
}

export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (
  options: AntigravityAdapterOptions,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    peerLinks: yield* Effect.serviceOption(PeerLinks.PeerLinks),
  };
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
