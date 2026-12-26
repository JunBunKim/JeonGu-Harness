import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowApplyTeamBlueprintInput,
  WorkflowApplyTeamBlueprintResult,
  WorkflowDefinitionChangeResult,
  WorkflowRestoreRetiredBotInput,
  WorkflowRestoreRetiredBotResult,
  WorkflowRetireBotInput,
  WorkflowRetireBotResult,
  WorkflowScanWorkspaceForSetupInput,
  WorkflowScanWorkspaceForSetupResult,
} from "@t3tools/contracts/workflow";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as TeamBlueprint from "@t3tools/shared/teamBlueprint";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import { OFF } from "../workflows/Workflows.ts";
import { makeRequireBotsOn } from "./botsGate.ts";
import {
  boundLogId,
  expectedProjectTeamWorkflowName,
  getFsErrorCode,
  isRoomDomainError,
  readTeamWorkflowName,
  RoomDomainError,
} from "./workflowRoomLog.ts";
import { ensureRealRoot, isSafeBotId, scanWorkspaceSetupFs } from "./workflowTeamSetupScanFs.ts";
import {
  commitRestoreWorkspaceRetiredBot,
  prepareRestoreWorkspaceRetiredBot,
  retireWorkspaceBot,
  validateWorkspaceTeamWriteTargets,
  writeWorkspaceTeamFiles,
} from "./workflowTeamSetupWriteFs.ts";

export type WorkflowTeamSetupError = RoomDomainError;

const saveProblem = (result: WorkflowDefinitionChangeResult) =>
  result.problems.map((p) => p.message).join("; ") || "Could not save workflow definition.";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const encoder = new TextEncoder();
const sha256Hex = (text: string) =>
  Effect.promise(() =>
    crypto.subtle
      .digest("SHA-256", encoder.encode(text))
      .then((buf) => Buffer.from(buf).toString("hex")),
  );
const failInput = (problem: string) => Effect.fail(new RoomDomainError({ problem }));

export const trySetupOp = <A>(
  op: string,
  projectId: string,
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
        : Effect.logWarning("WorkflowTeamSetup operation failed", {
            operation: op,
            projectId: boundLogId(projectId),
            code: getFsErrorCode(err.cause) ?? "unknown",
          }),
    ),
  );

/** `root` is the project's canonical folder: links resolved, true case. */
interface TeamWorkspace {
  readonly id: ProjectId;
  readonly root: string;
}

export class WorkflowTeamSetup extends Context.Service<
  WorkflowTeamSetup,
  {
    /**
     * Runs one change to a project's `team/` folder under the lock every other team change takes.
     * Not reentrant: `use` must not call this service.
     */
    readonly withWorkspace: <A, E, R>(
      projectId: ProjectId,
      use: (workspace: TeamWorkspace) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | WorkflowTeamSetupError, R>;
    readonly scanWorkspaceForSetup: (
      input: WorkflowScanWorkspaceForSetupInput,
    ) => Effect.Effect<WorkflowScanWorkspaceForSetupResult, WorkflowTeamSetupError>;
    readonly applyTeamBlueprint: (
      input: WorkflowApplyTeamBlueprintInput,
    ) => Effect.Effect<WorkflowApplyTeamBlueprintResult, WorkflowTeamSetupError>;
    readonly retireBot: (
      input: WorkflowRetireBotInput,
    ) => Effect.Effect<WorkflowRetireBotResult, WorkflowTeamSetupError>;
    readonly restoreRetiredBot: (
      input: WorkflowRestoreRetiredBotInput,
    ) => Effect.Effect<WorkflowRestoreRetiredBotResult, WorkflowTeamSetupError>;
  }
>()("t3/jeongu/WorkflowTeamSetup") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const workflowDefinitions = yield* WorkflowRuntime.WorkflowDefinitions;
  const requireBotsOn = yield* makeRequireBotsOn;
  const setupLocks = yield* KeyedLock.make<string>();
  const workflowLocks = yield* KeyedLock.make<string>();

  const requireProject = Effect.fn("WorkflowTeamSetup.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(
        Effect.mapError(
          (cause) => new RoomDomainError({ problem: "Could not read project.", cause }),
        ),
      );
    if (Option.isNone(project)) return yield* failInput("Project was not found.");
    const { id, workspaceRoot } = project.value;
    const root = yield* trySetupOp(
      "resolveRoot",
      id,
      () => ensureRealRoot(workspaceRoot),
      "Could not resolve project workspace.",
    );
    const workflowName = expectedProjectTeamWorkflowName(workspaceRoot);
    return { id, root, workspaceRoot, workflowName, workflowFileName: `${workflowName}.ts` };
  });

  const mutate = <A, E, R>(root: string, operation: Effect.Effect<A, E, R>) =>
    setupLocks.withLock(normalizeProjectPathForComparison(root), Effect.uninterruptible(operation));

  const readSource = Effect.fn("WorkflowTeamSetup.readSource")(function* (fileName: string) {
    const { files, problems } = yield* workflowDefinitions.read;
    const source = files.find((f) => f.name === fileName)?.source ?? null;
    return { source, workflowsOff: problems.some((p) => p.message === OFF) };
  });

  const withSavedWorkflow = Effect.fn("WorkflowTeamSetup.withSavedWorkflow")(
    function* <A>(fileName: string, source: string, commit: Effect.Effect<A, RoomDomainError>) {
      const { source: previous, workflowsOff } = yield* readSource(fileName);
      if (workflowsOff) return yield* failInput(OFF);
      const saved = yield* workflowDefinitions.save(fileName, source);
      if (!saved.changed) return yield* failInput(saveProblem(saved));

      // A reload can report problems after the runtime has already written the file.
      const result = yield* Effect.result(
        saved.problems.length > 0 ? failInput(saveProblem(saved)) : commit,
      );
      if (result._tag === "Success") return result.success;
      const { problem } = result.failure;
      if (previous === null) {
        return yield* failInput(`${problem} New workflow "${fileName}" remains on disk.`);
      }
      const restored = yield* workflowDefinitions.save(fileName, previous);
      if (!restored.changed || restored.problems.length > 0) {
        return yield* failInput(
          `${problem} Workflow rollback failed for "${fileName}". ${saveProblem(restored)}`,
        );
      }
      return yield* result.failure;
    },
    (effect, fileName) => workflowLocks.withLock(fileName.toLowerCase(), effect),
  );

  return WorkflowTeamSetup.of({
    withWorkspace: Effect.fn("WorkflowTeamSetup.withWorkspace")(function* (projectId, use) {
      const { id, root } = yield* requireProject(projectId);
      return yield* mutate(root, use({ id, root }));
    }),

    scanWorkspaceForSetup: Effect.fn("WorkflowTeamSetup.scanWorkspaceForSetup")(function* (input) {
      const { id, root, workspaceRoot, workflowName, workflowFileName } = yield* requireProject(
        input.projectId,
      );
      const [{ source, workflowsOff }, fsScan] = yield* setupLocks.withLock(
        normalizeProjectPathForComparison(root),
        Effect.all([
          readSource(workflowFileName),
          trySetupOp("scan", id, () => scanWorkspaceSetupFs(root), "Could not scan workspace."),
        ]),
      );
      return {
        projectId: id,
        projectRoot: workspaceRoot,
        workflowName,
        workflowFileName,
        existingWorkflowSource: source,
        ...fsScan,
        scanWarnings: workflowsOff ? [...fsScan.scanWarnings, OFF] : fsScan.scanWarnings,
      };
    }),

    applyTeamBlueprint: Effect.fn("WorkflowTeamSetup.applyTeamBlueprint")(function* (input) {
      yield* requireBotsOn;
      const validated = TeamBlueprint.validateTeamBlueprint(input.blueprint);
      if (!validated.ok) return yield* failInput(validated.problem);
      const expectedHash = input.expectedScriptSha256.toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
        return yield* failInput("expectedScriptSha256 must be a 64-character SHA-256 hex digest.");
      }
      const { id, root, workflowName, workflowFileName } = yield* requireProject(input.projectId);
      const rendered = TeamBlueprint.renderTeamBlueprint(workflowName, validated.value);
      const teamFiles = [
        ...rendered.profiles.map((p) => ({ rel: p.relativePath, contents: p.contents })),
        { rel: "team/team.json", contents: rendered.teamJson },
      ];
      const scriptSha256 = yield* sha256Hex(rendered.workflowSource);
      if (scriptSha256 !== expectedHash) {
        return yield* failInput(
          "Approved blueprint script digest does not match generated workflow script; re-preview before approving.",
        );
      }
      return yield* mutate(
        root,
        Effect.gen(function* () {
          yield* trySetupOp(
            "validateTeamTargets",
            id,
            () => validateWorkspaceTeamWriteTargets(root, teamFiles),
            "Workspace team targets are not writable.",
          );
          const at = yield* nowIso;
          const written = yield* withSavedWorkflow(
            workflowFileName,
            rendered.workflowSource,
            trySetupOp(
              "writeTeamFiles",
              id,
              () => writeWorkspaceTeamFiles(root, teamFiles, at),
              "Could not write workspace team files.",
            ),
          );
          return { workflowName, workflowFileName, scriptSha256, ...written };
        }),
      );
    }),

    retireBot: Effect.fn("WorkflowTeamSetup.retireBot")(function* (input) {
      yield* requireBotsOn;
      const botId = input.botId.trim();
      if (!isSafeBotId(botId)) return yield* failInput("Invalid botId.");
      const { id, root, workflowName, workflowFileName } = yield* requireProject(input.projectId);
      return yield* mutate(
        root,
        Effect.gen(function* () {
          let source: string | null = null;
          if (input.archiveWorkflow) {
            const definition = yield* readSource(workflowFileName);
            if (definition.workflowsOff) return yield* failInput(OFF);
            source = definition.source;
            const configured = yield* trySetupOp(
              "readTeamWorkflowName",
              id,
              () => readTeamWorkflowName(root),
              "Could not read team/team.json.",
            );
            if (configured !== null && configured !== workflowName) {
              return yield* failInput(
                `team/team.json teamWorkflow does not match expected "${workflowName}".`,
              );
            }
          }
          const snapshot = source === null ? null : { fileName: workflowFileName, source };
          const at = yield* nowIso;
          return yield* trySetupOp(
            "retireBot",
            id,
            () => retireWorkspaceBot(root, botId, at, snapshot),
            "Could not archive retired bot.",
          );
        }),
      );
    }),

    restoreRetiredBot: Effect.fn("WorkflowTeamSetup.restoreRetiredBot")(function* (input) {
      yield* requireBotsOn;
      const archiveId = input.archiveId.trim();
      if (!TeamBlueprint.ARCHIVE_ID_PATTERN.test(archiveId))
        return yield* failInput("Invalid archiveId.");
      const { id, root, workflowFileName } = yield* requireProject(input.projectId);
      return yield* mutate(
        root,
        Effect.gen(function* () {
          const prep = yield* trySetupOp(
            "prepareRestore",
            id,
            () => prepareRestoreWorkspaceRetiredBot(root, archiveId),
            "Could not validate retired bot archive.",
          );
          const at = yield* nowIso;
          const commit = trySetupOp(
            "commitRestore",
            id,
            () => commitRestoreWorkspaceRetiredBot(prep, at),
            "Could not restore retired bot archive.",
          );
          const snapshot = input.restoreWorkflow && prep.workflowSnapshot;
          if (!snapshot) return { ...(yield* commit), workflowRestored: false };
          if (snapshot.fileName !== workflowFileName) {
            return yield* failInput("Archived workflow does not match the project workflow.");
          }
          const committed = yield* withSavedWorkflow(workflowFileName, snapshot.source, commit);
          return { ...committed, workflowRestored: true };
        }),
      );
    }),
  });
});

export const layer = Layer.effect(WorkflowTeamSetup, make);
