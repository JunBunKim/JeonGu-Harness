import type {
  WorkflowAppendRoomNoteInput,
  WorkflowAppendRoomNoteResult,
  WorkflowEnforcementStatus,
  WorkflowGetThreadEnforcementInput,
  WorkflowStartInput,
  WorkflowStartResult,
} from "@t3tools/contracts/workflow";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { botMissionBuiltIn, startBuiltIn } from "../workflows/builtIn.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { readActiveMakers } from "./botMissionFiles.ts";
import type { BotMission } from "./botMissionInput.ts";
import * as BotTeamAcceptance from "./BotTeamAcceptance.ts";
import { makeRequireBotsOn } from "./botsGate.ts";
import { computeRolePolicyEnforcementTier, WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";
import {
  appendRoomLogLine,
  boundLogId,
  getFsErrorCode,
  isRoomDomainError,
  readBoundedRoomContext,
  ROOM_LOG_REL,
  RoomDomainError,
  serializeRoomLogEntry,
} from "./workflowRoomLog.ts";
import { ensureRealRoot } from "./workflowTeamSetupScanFs.ts";

const MAX_NOTE_CHARS = 2_000;
const MAX_BOT_ID_CHARS = 128;

export type WorkflowTeamRoomError = RoomDomainError;

const failInput = (problem: string) => Effect.fail(new RoomDomainError({ problem }));

const tryRoomOp = <A>(
  operation: string,
  projectId: WorkflowStartInput["projectId"],
  fn: () => Promise<A>,
  fallback: string,
) =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      isRoomDomainError(cause) ? cause : new RoomDomainError({ problem: fallback, cause }),
  }).pipe(
    Effect.tapError((err) =>
      err.cause === undefined
        ? Effect.void
        : Effect.logWarning("WorkflowTeamRoom operation failed", {
            operation,
            projectId: boundLogId(projectId),
            code: getFsErrorCode(err.cause) ?? "unknown",
          }),
    ),
  );

export class WorkflowTeamRoom extends Context.Service<
  WorkflowTeamRoom,
  {
    readonly startRoomRun: (
      input: WorkflowStartInput,
    ) => Effect.Effect<WorkflowStartResult, Workflows.WorkflowError | WorkflowTeamRoomError>;
    readonly appendRoomNote: (
      input: WorkflowAppendRoomNoteInput,
    ) => Effect.Effect<WorkflowAppendRoomNoteResult, WorkflowTeamRoomError>;
    readonly getThreadEnforcement: (
      input: WorkflowGetThreadEnforcementInput,
    ) => Effect.Effect<WorkflowEnforcementStatus, WorkflowTeamRoomError>;
  }
>()("t3/jeongu/WorkflowTeamRoom") {}

const make = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const projects = yield* ProjectService.ProjectService;
  const rolePolicies = yield* WorkflowRolePolicyStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const requireBotsOn = yield* makeRequireBotsOn;
  const teams = yield* BotTeamAcceptance.BotTeamAcceptance;
  const roomLogLocks = yield* KeyedLock.make<string>();

  const requireProject = (projectId: WorkflowStartInput["projectId"]) =>
    projects.getById(projectId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read project", {
          projectId: boundLogId(projectId),
          errorTag: cause._tag,
        }),
      ),
      Effect.mapError(
        (cause) => new RoomDomainError({ problem: "Could not read project.", cause }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => failInput("Project was not found."),
          onSome: Effect.succeed,
        }),
      ),
    );

  return WorkflowTeamRoom.of({
    startRoomRun: Effect.fn("WorkflowTeamRoom.startRoomRun")(function* (input) {
      yield* requireBotsOn;
      const prompt = input.prompt.trim();
      if (!prompt) return yield* failInput("Prompt must not be empty.");
      const key = input.idempotencyKey.trim();
      if (!key) return yield* failInput("idempotencyKey must not be empty.");
      const { id, workspaceRoot: root } = yield* requireProject(input.projectId);
      const team = yield* teams.verify(id);
      if (team.status === "none") {
        return yield* failInput("This project has no accepted bot team. Accept one in Setup.");
      }
      if (team.status === "changed") {
        return yield* failInput(
          `The bot team changed since it was accepted. Review it in Setup. ${team.reasons.join(" ")}`,
        );
      }
      // The folder itself, as a project can be opened through a link to it.
      const projectRoot = yield* tryRoomOp(
        "resolveRoot",
        id,
        () => ensureRealRoot(root),
        "Could not resolve project workspace.",
      );
      if ((yield* readActiveMakers(projectRoot, team.settings.makers)).length === 0) {
        return yield* failInput("Every maker is paused. Resume one first.");
      }
      const canonical = normalizeProjectPathForComparison(root);
      const roomContext = yield* roomLogLocks.withLock(
        canonical,
        tryRoomOp(
          "readRoomLog",
          id,
          () => readBoundedRoomContext(root),
          "Could not read room log.",
        ),
      );
      const mission: BotMission = {
        environmentId: yield* environment.getEnvironmentId,
        projectId: id,
        projectRoot,
        canonicalProjectRoot: normalizeProjectPathForComparison(projectRoot),
        prompt,
        settings: team.settings,
        checkFiles: team.checkFiles,
        ...(roomContext.length > 0
          ? { roomContext: roomContext as BotMission["roomContext"] }
          : {}),
      };
      return yield* startBuiltIn(workflows, botMissionBuiltIn, mission, {
        // Scope by projectId so two projects sharing a folder basename never collide on one key.
        idempotencyKey: `room:${encodeURIComponent(id)}:${key}`,
        reservedTags: [`project:${canonical}`, `room:${canonical}`],
      });
    }),
    appendRoomNote: Effect.fn("WorkflowTeamRoom.appendRoomNote")(function* (input) {
      yield* requireBotsOn;
      const note = input.note.trim();
      if (!note) return yield* failInput("Room note must not be empty.");
      if (note.length > MAX_NOTE_CHARS) {
        return yield* failInput(`Room note exceeds ${MAX_NOTE_CHARS} characters.`);
      }
      const botId = input.botId?.trim();
      if (botId && botId.length > MAX_BOT_ID_CHARS) {
        return yield* failInput(`botId exceeds ${MAX_BOT_ID_CHARS} characters.`);
      }
      const { id, workspaceRoot: root } = yield* requireProject(input.projectId);
      const lockKey = normalizeProjectPathForComparison(root);
      const at = DateTime.formatIso(yield* DateTime.now);
      const entry: Record<string, string> = {
        at,
        ...(botId ? { botId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        note,
      };
      const serialized = yield* Effect.try({
        try: () => serializeRoomLogEntry(entry),
        catch: (cause) =>
          isRoomDomainError(cause)
            ? cause
            : new RoomDomainError({
                problem: `Could not serialize room note for ${ROOM_LOG_REL}.`,
                cause,
              }),
      });
      // Uninterruptible inside the lock so client cancellation never lets a second append race.
      const write = tryRoomOp(
        "appendRoomNote",
        id,
        () => appendRoomLogLine(root, serialized),
        `Could not append to ${ROOM_LOG_REL}.`,
      );
      yield* roomLogLocks.withLock(lockKey, Effect.uninterruptible(write));
      return { at, path: ROOM_LOG_REL };
    }),
    getThreadEnforcement: Effect.fn("WorkflowTeamRoom.getThreadEnforcement")(function* (input) {
      const here = yield* environment.getEnvironmentId;
      const isLinkedEnvironment = input.environmentId !== undefined && input.environmentId !== here;
      const logFailure = (cause: { readonly _tag: string }) =>
        Effect.logWarning("WorkflowTeamRoom operation failed", {
          operation: "getThreadEnforcement",
          threadId: boundLogId(input.threadId),
          errorTag: cause._tag,
        });
      const rolePolicy = yield* rolePolicies.get(input.threadId).pipe(
        Effect.tapError(logFailure),
        Effect.mapError(
          (cause) => new RoomDomainError({ problem: "Could not read thread role policy.", cause }),
        ),
      );
      const questions = yield* workflows.questions.pipe(
        Effect.catchTags({
          WorkflowInputError: (e) =>
            e.problem === Workflows.OFF ? Effect.undefined : Effect.fail(e),
        }),
        Effect.tapError(logFailure),
        Effect.mapError(
          (cause) =>
            new RoomDomainError({ problem: "Could not read open workflow questions.", cause }),
        ),
      );
      const openQuestions = questions?.filter(
        (q) =>
          q.thread?.threadId === input.threadId &&
          (q.thread.environmentId ?? here) === (input.environmentId ?? here),
      );
      const status = (driver?: string | null) => {
        const tier = computeRolePolicyEnforcementTier({ driver, rolePolicy, isLinkedEnvironment });
        return openQuestions ? { ...tier, openQuestions } : tier;
      };
      if (isLinkedEnvironment) return status();
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const allProviders = yield* providers.getProviders;
      const driver =
        shell === null
          ? null
          : (allProviders.find((p) => p.instanceId === shell.modelSelection.instanceId)?.driver ??
            null);
      return status(driver);
    }),
  });
});

export const layer = Layer.effect(WorkflowTeamRoom, make);
