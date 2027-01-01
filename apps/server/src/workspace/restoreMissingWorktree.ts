import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { type TerminalCwdNotFoundError, TerminalCwdStatError } from "@t3tools/contracts/terminal";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import {
  isWorktreeRecoveryConflict,
  makeWorktreeRecovery,
  type WorktreeRecoveryConflict,
  WorktreeRecoveryOccupiedError,
  WorktreeRecoveryUnverifiedError,
} from "../jeongu/worktreeRecovery.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { linkedAdminDir, REMOVAL_MARK, undoStoppedRemoval } from "../vcs/worktreeRemoval.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);

// A stopped turn can interrupt recovery after `git worktree add` and before the submodules are in.
// Kept in the worktree's Git admin folder: it outlasts a restart and leaves with the worktree.
const PENDING_SUBMODULES_MARK = "t3-submodules-pending";

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
  /** Asking thread for an agent-handoff pending setup; null means an unreadable marker (fail closed). */
  readonly askingThreadId?: ThreadId | null | undefined;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

// Only folders holding nothing but leftovers are cleared, never user files.
const isLeftoverWorktreeFolder = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(path.join(worktreePath, ".git")).pipe(
    Effect.flatMap((hasGit) =>
      hasGit
        ? Effect.succeed(false)
        : fileSystem.readDirectory(worktreePath).pipe(
            Effect.flatMap((entries) =>
              Effect.forEach(entries, (entry) =>
                LEFTOVER_WORKTREE_ENTRIES.has(entry)
                  ? fileSystem
                      .stat(path.join(worktreePath, entry))
                      .pipe(Effect.map((info) => info.type === "Directory"))
                  : Effect.succeed(false),
              ),
            ),
            Effect.map((leftovers) => leftovers.every(Boolean)),
          ),
    ),
    Effect.orElseSucceed(() => false),
  );

const isRemovedWorktree = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(worktreePath).pipe(
    Effect.orElseSucceed(() => true),
    Effect.flatMap((exists) =>
      exists ? isLeftoverWorktreeFolder(fileSystem, path, worktreePath) : Effect.succeed(true),
    ),
  );

// A checkout that is gone or holds only leftovers, which restoring would check out again.
export const makeFindRemovedWorktree = Effect.fn("makeFindRemovedWorktree")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isRemoved = (worktreePath: string) => isRemovedWorktree(fileSystem, path, worktreePath);
  return Effect.fn("findRemovedWorktree")(function* (
    thread: Pick<WorktreeThread, "worktreePath" | "branch">,
  ) {
    const { worktreePath } = thread;
    if (worktreePath === null || thread.branch === null) return Option.none<string>();
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder === null) {
      return (yield* isRemoved(worktreePath)) && (yield* isManagedWorktreePath(worktreePath))
        ? Option.some(worktreePath)
        : Option.none<string>();
    }
    // A project folder that is not a checkout itself may hold nothing but its repositories' links.
    if (
      !taskFolder.projectIsWorktree &&
      !(yield* fileSystem.exists(taskFolder.projectPath).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return Option.some(taskFolder.projectPath);
    }
    return yield* Effect.findFirst(
      [
        ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
        ...taskFolder.repositories.map((entry) => entry.worktreePath),
      ],
      isRemoved,
    );
  });
});

// What storage cleanup saved for the thread, whatever is at its path now.
const makeFindSavedWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const projects = yield* ProjectService.ProjectService;
  const recovery = yield* makeWorktreeRecovery;
  return Effect.fn("restoreMissingWorktree.findSaved")(function* (thread: WorktreeThread) {
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const root = project?.workspaceRoot ?? "";
    const hasRoot = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => root !== ""));
    const saved = yield* recovery.findSaved(thread, hasRoot ? root : undefined);
    return saved === null || project === undefined ? null : { project, saved };
  });
});

/**
 * Checks a removed worktree out again on what storage cleanup recorded it had, which is not always
 * the thread's branch. Returns the record, which the caller forgets once it keeps the checkout, or
 * null when there is none.
 */
export const addSavedCheckout = Effect.fn("restoreMissingWorktree.addSavedCheckout")(function* (
  gitWorkflow: GitWorkflowService.GitWorkflowService["Service"],
  input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
  createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
) {
  const { cwd, worktreePath } = input;
  const saved = yield* gitWorkflow.findSavedWorktreeHead({ cwd, path: worktreePath });
  if (saved === null) return null;
  const { refName, savedRef } = saved;
  // Git detaches HEAD for a ref outside refs/heads.
  yield* gitWorkflow
    .createWorktree({ cwd, refName, path: worktreePath }, createWorktreeOptions)
    .pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeRecreateError({
            worktreePath,
            branch: refName === savedRef ? input.branch : refName,
            cause,
          }),
      ),
    );
  return saved;
});

export const makeRestoreMissingWorktree = Effect.fn("makeRestoreMissingWorktree")(function* (
  markSetupPending: (worktreePath: string) => Effect.Effect<void>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const recovery = yield* makeWorktreeRecovery;
  const findSavedWorktree = yield* makeFindSavedWorktree;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  const isLeftoverFolder = (worktreePath: string) =>
    isLeftoverWorktreeFolder(fileSystem, path, worktreePath);
  // `git worktree add` refuses a non-empty target but accepts an empty one. Keep the folder
  // itself: Windows cannot remove a folder that is still a terminal's or provider's cwd.
  const clearLeftovers = (worktreePath: string) =>
    fileSystem
      .readDirectory(worktreePath)
      .pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
            { discard: true },
          ),
        ),
      );
  // A failed hook can leave a usable checkout. Record its pending setup even if the turn stops.
  const markRetainedCheckout = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((checkedOut) => (checkedOut ? markSetupPending(worktreePath) : Effect.void)),
      Effect.uninterruptible,
    );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const recordPendingSubmodules = Effect.fn("restoreMissingWorktree.recordPendingSubmodules")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const mark = path.join(adminDir, PENDING_SUBMODULES_MARK);
      yield* fileSystem.writeFileString(mark, "");
      return mark;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Every turn start asks, so one listing of the small admin folder answers for both marks.
  const findInterrupted = Effect.fn("restoreMissingWorktree.findInterrupted")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const names = yield* fileSystem.readDirectory(adminDir);
      return {
        adminDir,
        removal: names.includes(REMOVAL_MARK),
        submodules: names.includes(PENDING_SUBMODULES_MARK),
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => null),
  );
  const finishInterrupted = Effect.fn("restoreMissingWorktree.finishInterrupted")(
    function* (checkout: { readonly cwd: string; readonly worktreePath: string }) {
      const interrupted = yield* findInterrupted(checkout.worktreePath);
      if (interrupted?.removal)
        yield* undoStoppedRemoval(checkout.worktreePath, interrupted.adminDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      if (!interrupted?.submodules) return;
      const mark = path.join(interrupted.adminDir, PENDING_SUBMODULES_MARK);
      yield* Effect.logWarning("finishing an interrupted worktree checkout", checkout);
      yield* gitWorkflow.updateWorktreeSubmodules(checkout);
      yield* fileSystem.remove(mark, { force: true });
    },
  );

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
        return { refName, baseRefName: refName };
      }
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const addCheckout = Effect.fn("restoreMissingWorktree.addCheckout")(function* (
    input: Readonly<Record<"cwd" | "worktreePath" | "branch", string> & { commit?: string }>,
    createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const { cwd, worktreePath, branch, commit } = input;
    yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, ...(commit ? {} : { branch }) });
    // Storage cleanup records either this commit or a head on no branch or another one, never both.
    const saved =
      commit === undefined
        ? yield* addSavedCheckout(gitWorkflow, input, createWorktreeOptions)
        : null;
    if (saved !== null) {
      yield* gitWorkflow.forgetWorktreeHead({ cwd, saved }).pipe(Effect.ignore({ log: true }));
      return;
    }
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    // A saved commit is the only one its missing branch may start from.
    if (commit !== undefined) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: commit, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const remoteName = yield* gitWorkflow
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch);
    if (pushedRef !== null) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: pushedRef, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createWorktreeOptions,
    );
  });
  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (
    input: Parameters<typeof addCheckout>[0],
    options?: Pick<GitVcsDriver.CreateWorktreeOptions, "refreshIndexBeforeReturning">,
  ) {
    let mark: string | null = null;
    yield* addCheckout(input, {
      ...options,
      progress: {
        onWorktreeClaimed: (worktreePath) =>
          recordPendingSubmodules(worktreePath).pipe(
            Effect.map((pending) => {
              mark = pending;
            }),
            Effect.ignore({ log: true }),
          ),
      },
    }).pipe(
      // A failed or stopped post-checkout hook can leave the worktree before the claim callback.
      Effect.onError(() =>
        mark !== null
          ? Effect.void
          : recordPendingSubmodules(input.worktreePath).pipe(Effect.ignore({ log: true })),
      ),
    );
    if (mark !== null) yield* fileSystem.remove(mark, { force: true });
  });

  type Found = NonNullable<Effect.Success<ReturnType<typeof findSavedWorktree>>>;
  // Each step can be repeated, so a restore that was stopped halfway finishes on the next one.
  const restoreSaved = Effect.fn("restoreMissingWorktree.restoreSaved")(
    function* ({ project, saved }: Found, rollback: { readonly keepLeftovers: boolean } | null) {
      const { threadId, ref, cwd, worktreePath, branch, commit } = saved;
      const occupied = new WorktreeRecoveryOccupiedError({ worktreePath, branch, commit });
      if (yield* recovery.isRestored(saved)) {
        yield* finishInterrupted({ cwd, worktreePath });
        return yield* recovery.retire(saved);
      }
      if (!saved.hasRef) return yield* new WorktreeRecoveryUnverifiedError({ threadId, ref });
      const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
      const reusable = rollback?.keepLeftovers
        ? fileSystem.readDirectory(worktreePath).pipe(
            Effect.map((entries) => entries.length === 0),
            Effect.orElseSucceed(() => false),
          )
        : isLeftoverFolder(worktreePath);
      if (
        (exists && !(yield* reusable)) ||
        !(yield* isManagedWorktreePath(worktreePath)) ||
        (yield* recovery.isClaimed(saved))
      )
        return yield* occupied;
      // Marked first: a checkout found restored later still gets its setup, while one that cleanup
      // never got to remove does not get it again.
      yield* markSetupPending(worktreePath);
      if (exists) yield* clearLeftovers(worktreePath);
      yield* recreateMissingWorktree(
        { cwd, worktreePath, branch, commit },
        // The checkpoint restore that follows a rollback's needs index.lock.
        { refreshIndexBeforeReturning: rollback !== null },
      );
      if (!(yield* recovery.isRestored(saved))) return yield* occupied;
      yield* recovery.retire(saved);
      return { project, worktreePath };
    },
    (effect, { saved: { worktreePath, branch } }) =>
      Effect.mapError(effect, (cause) =>
        isWorktreeRecoveryConflict(cause)
          ? cause
          : new WorktreeRecreateError({ worktreePath, branch, cause }),
      ),
  );

  const findSavedRestore = Effect.fn("restoreMissingWorktree.findSavedRestore")(function* (
    thread: WorktreeThread,
    options: { readonly keepLeftovers: boolean },
  ) {
    const found = yield* findSavedWorktree(thread);
    return found === null
      ? null
      : restoreSaved(found, options).pipe(Effect.asVoid, Effect.uninterruptible);
  });

  const restore = Effect.fn("restoreMissingWorktree")(function* (thread: WorktreeThread) {
    const { worktreePath, branch } = thread;
    const found = yield* findSavedWorktree(thread);
    if (found !== null) return yield* restoreSaved(found, null);
    if (worktreePath === null) return;
    if (branch === null) return yield* recreateScratchFolder(thread, worktreePath);
    // A task folder can miss one repository's worktree while the thread's own folder is there.
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder !== null) {
      // An empty plain project folder lost only its repositories, so it counts only when gone.
      const folderRemoved = taskFolder.projectIsWorktree
        ? isRemovedWorktree(fileSystem, path, worktreePath)
        : fileSystem.exists(worktreePath).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => true),
          );
      // Setup ran in the thread's own folder, so only that folder coming back needs it again.
      const removed = yield* folderRemoved;
      yield* taskFolders
        .restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
          recreate: (checkout) =>
            Effect.logWarning("recreating missing worktree", {
              threadId: thread.id,
              worktreePath: checkout.worktreePath,
              branch,
            }).pipe(
              Effect.andThen(isLeftoverFolder(checkout.worktreePath)),
              Effect.flatMap((leftover) =>
                leftover ? clearLeftovers(checkout.worktreePath) : Effect.void,
              ),
              Effect.andThen(
                recreateMissingWorktree({
                  cwd: checkout.repositoryPath,
                  worktreePath: checkout.worktreePath,
                  branch,
                }),
              ),
              Effect.mapError((cause) =>
                cause._tag === "WorktreeRecreateNoBaseError" ||
                cause._tag === "WorktreeRecreateError"
                  ? cause
                  : new WorktreeRecreateError({
                      worktreePath: checkout.worktreePath,
                      branch,
                      cause,
                    }),
              ),
            ),
        })
        .pipe(
          Effect.andThen(
            Effect.forEach(
              [
                ...(taskFolder.projectIsWorktree
                  ? [{ cwd: taskFolder.projectRoot, worktreePath: taskFolder.projectPath }]
                  : []),
                ...taskFolder.repositories.map((repository) => ({
                  cwd: repository.repositoryPath,
                  worktreePath: repository.worktreePath,
                })),
              ],
              finishInterrupted,
              { discard: true },
            ),
          ),
          Effect.tapError(() => (removed ? markRetainedCheckout(worktreePath) : Effect.void)),
          Effect.mapError((cause) =>
            cause._tag === "WorktreeRecreateError" ||
            cause._tag === "WorktreeRecreateNoBaseError" ||
            cause._tag === "TaskFolderCheckoutBlockedError"
              ? cause
              : new WorktreeRecreateError({ worktreePath, branch, cause }),
          ),
        );
      if (!removed || (yield* folderRemoved)) return;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      return project === undefined ? undefined : { project, worktreePath };
    }
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    const leftover = exists && (yield* isLeftoverFolder(worktreePath));
    const interrupted = exists && !leftover ? yield* findInterrupted(worktreePath) : null;
    if (interrupted?.removal) {
      yield* undoStoppedRemoval(worktreePath, interrupted.adminDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    }
    const pending = interrupted?.submodules === true;
    if ((exists && !leftover && !pending) || !(yield* isManagedWorktreePath(worktreePath))) return;
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) return;
    if (pending) {
      yield* finishInterrupted({ cwd: project.workspaceRoot, worktreePath }).pipe(
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    } else {
      yield* Effect.logWarning("recreating missing worktree", {
        threadId: thread.id,
        worktreePath,
        branch,
      });
      yield* (leftover ? clearLeftovers(worktreePath) : Effect.void).pipe(
        Effect.andThen(
          recreateMissingWorktree({ cwd: project.workspaceRoot, worktreePath, branch }),
        ),
        Effect.tapError(() => markRetainedCheckout(worktreePath)),
        Effect.mapError((cause) =>
          cause._tag === "WorktreeRecreateNoBaseError" || cause._tag === "WorktreeRecreateError"
            ? cause
            : new WorktreeRecreateError({ worktreePath, branch, cause }),
        ),
      );
    }
    return { project, worktreePath };
  });
  return { restore, findSavedRestore };
});

type RestoreError =
  | WorktreeRecreateError
  | WorktreeRecreateNoBaseError
  | TaskFolders.TaskFolderCheckoutBlockedError
  | WorktreeRecoveryConflict;

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore` for a caller already holding the worktree's workspace lease. */
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore`, only when storage cleanup saved a commit the thread has not reopened on yet. */
    readonly restoreSaved: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /**
     * The restore of a commit storage cleanup saved, for a rollback to run under its own lease once
     * its other checks pass. Null when nothing was saved. `keepLeftovers` refuses a folder that
     * still holds anything, even only dependencies.
     */
    readonly findSavedRestore: (
      thread: WorktreeThread,
      options: { readonly keepLeftovers: boolean },
    ) => Effect.Effect<Effect.Effect<void, RestoreError> | null, WorktreeRecoveryConflict>;
    /** Drops what cleanup saved for a workspace a thread left. Must precede the caller's lease. */
    readonly retireLeft: (
      thread: Pick<WorktreeThread, "id" | "worktreePath">,
    ) => Effect.Effect<void, WorktreeRecoveryConflict>;
    /** Records that a recreated checkout still needs its setup. */
    readonly markSetupPending: (worktreePath: string, owner?: ThreadId) => Effect.Effect<void>;
    /** A checkout this service recreated whose setup is running or has not succeeded yet. */
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined>;
    readonly setupDone: (worktreePath: string) => Effect.Effect<void, PlatformError.PlatformError>;
    /**
     * Waits for another setup running in the checkout, then runs `setup` if it is still pending, so
     * threads sharing it run it once. `recreated` runs it even when the marker write failed.
     */
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
      options: { readonly recreated: boolean; readonly project: Project },
    ) => Effect.Effect<A | undefined, E, R>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Sends and terminals restore before dispatch, so turn start finds the checkout present and
    // runs setup from this marker. It lives on disk, is keyed by checkout and is cleared only
    // once setup succeeds, so a failed, stopped or restarted setup runs again on the next turn.
    const pendingSetupDir = path.join(stateDir, "pending-worktree-setup");
    const digest = yield* Digest.Digest;
    const pendingSetupMarker = Effect.fn("ThreadWorktreeRestore.pendingSetupMarker")(
      (worktreePath: string) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(path.resolve(worktreePath)))
          .pipe(Effect.map((hash) => path.join(pendingSetupDir, Hex.encode(hash)))),
    );
    // The marker stays until setup succeeds, so this makes a second thread sharing the checkout
    // wait for the setup the first one runs instead of starting it again.
    const setupRunning = new Map<
      string,
      { readonly project: Project; readonly ended: Deferred.Deferred<void>; readonly seq: number }
    >();
    const setupPendingInMemory = new Map<string, ThreadId | undefined>();
    const markerLock = yield* Semaphore.make(1);
    let markSeq = 0;
    const pendingSeq = new Map<string, number>();
    const completedSeq = new Map<string, number>();
    const clearMarker = (worktreePath: string) =>
      pendingSetupMarker(worktreePath).pipe(
        Effect.flatMap((m) => fileSystem.remove(m, { force: true })),
        Effect.ignore({ log: true }),
        Effect.andThen(
          Effect.sync(() => void setupPendingInMemory.delete(path.resolve(worktreePath))),
        ),
      );
    const readPending = (worktreePath: string) => {
      const key = path.resolve(worktreePath);
      if (setupPendingInMemory.has(key))
        return Effect.succeed({ askingThreadId: setupPendingInMemory.get(key) });
      return pendingSetupMarker(worktreePath).pipe(
        Effect.flatMap((m) => fileSystem.readFileString(m)),
        Effect.map((s) => {
          if (s === "") return {};
          const id = s.startsWith("agent:") ? s.slice(6).trim() : "";
          return { askingThreadId: id ? ThreadId.make(id) : null };
        }),
        Effect.catch((e) => {
          const notDir = (e.cause as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR";
          return Effect.succeed(
            e.reason._tag === "NotFound" || notDir ? undefined : { askingThreadId: null },
          );
        }),
      );
    };
    const writeMarker = (marker: string, id?: ThreadId) =>
      id === undefined
        ? fileSystem.writeFileString(marker, "")
        : Effect.scoped(
            fileSystem.makeTempFileScoped({ directory: pendingSetupDir, prefix: ".tmp-" }).pipe(
              Effect.tap((tmp) => fileSystem.writeFileString(tmp, `agent:${id}`)),
              Effect.flatMap((tmp) => fileSystem.rename(tmp, marker)),
            ),
          );
    const markPending = Effect.fnUntraced(function* (
      worktreePath: string,
      seq: number,
      askingThreadId?: ThreadId,
    ) {
      const key = path.resolve(worktreePath);
      if (seq <= (completedSeq.get(key) ?? 0) || seq < (pendingSeq.get(key) ?? 0)) return;
      const cur = askingThreadId ? yield* readPending(worktreePath) : undefined;
      pendingSeq.set(key, seq);
      if (cur && cur.askingThreadId === undefined) return;
      yield* fileSystem.makeDirectory(pendingSetupDir, { recursive: true }).pipe(
        Effect.andThen(pendingSetupMarker(worktreePath)),
        Effect.flatMap((m) => writeMarker(m, askingThreadId)),
        Effect.tap(() => Effect.sync(() => void setupPendingInMemory.delete(key))),
        Effect.catch((cause) => {
          setupPendingInMemory.set(key, askingThreadId);
          return Effect.logWarning("failed to record pending worktree setup", {
            worktreePath,
            cause,
          });
        }),
      );
    }, markerLock.withPermits(1));
    const markSetupPending = Effect.fn("ThreadWorktreeRestore.markSetupPending")(function* (
      worktreePath: string,
      askingThreadId?: ThreadId,
    ) {
      const seq = ++markSeq;
      const { busy } = yield* Quiescence.Quiescence;
      yield* busy(markPending(worktreePath, seq, askingThreadId));
    });
    const retirePending = Effect.fnUntraced(function* (worktreePath: string, seq: number) {
      const key = path.resolve(worktreePath);
      completedSeq.set(key, Math.max(completedSeq.get(key) ?? 0, seq));
      if ((pendingSeq.get(key) ?? 0) > seq) return;
      pendingSeq.delete(key);
      yield* clearMarker(worktreePath);
    }, markerLock.withPermits(1));
    yield* setupTracker.onWaitingSetupSettled({
      nextSeq: () => ++markSeq,
      failed: markPending,
      completed: retirePending,
    });
    const { restore, findSavedRestore } = yield* makeRestoreMissingWorktree(markSetupPending);
    const restoreLeased = Effect.fn("ThreadWorktreeRestore.restoreLeased")(
      function* (thread: WorktreeThread) {
        const result = yield* restore(thread);
        if (result !== undefined) yield* markSetupPending(result.worktreePath);
      },
      // A cancelled request must not leave a recreated checkout without its pending setup.
      Effect.uninterruptible,
    );
    const findSavedWorktree = yield* makeFindSavedWorktree;
    const { retireLeft } = yield* makeWorktreeRecovery;
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")(function* (thread: WorktreeThread) {
        yield* retireLeft(thread);
        yield* thread.worktreePath === null
          ? restoreLeased(thread)
          : withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread));
      }),
      restoreLeased,
      findSavedRestore,
      restoreSaved: Effect.fn("ThreadWorktreeRestore.restoreSaved")(function* (
        thread: WorktreeThread,
      ) {
        yield* retireLeft(thread);
        // Only a hint: it can catch cleanup halfway, and leasing every launch would wait for a push.
        const found = yield* findSavedWorktree(thread).pipe(Effect.orElseSucceed(() => undefined));
        if (found === null || thread.worktreePath === null) return;
        yield* withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread));
      }),
      retireLeft,
      markSetupPending,
      pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function* ({
        projectId,
        worktreePath,
      }: Pick<WorktreeThread, "projectId" | "worktreePath">) {
        if (worktreePath === null) return undefined;
        const running = setupRunning.get(path.resolve(worktreePath));
        const pending = yield* readPending(worktreePath);
        if (running !== undefined) return { project: running.project, worktreePath, ...pending };
        if (pending === undefined) return undefined;
        // A failed lookup leaves the marker, so setup runs on the next turn.
        const project = yield* projects.getById(projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        return project === undefined ? undefined : { project, worktreePath, ...pending };
      }),
      // A marker left behind would rerun setup on the retried start, so this fails instead.
      setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function* (worktreePath: string) {
        const key = path.resolve(worktreePath);
        const seq = setupRunning.get(key)?.seq;
        if (seq !== undefined) {
          completedSeq.set(key, Math.max(completedSeq.get(key) ?? 0, seq));
          if ((pendingSeq.get(key) ?? 0) > seq) return;
        }
        const marker = yield* pendingSetupMarker(worktreePath);
        yield* fileSystem.remove(marker, { force: true }).pipe(
          // A regular file in place of the setup directory means the marker cannot exist.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.void,
          ),
        );
        setupPendingInMemory.delete(key);
        pendingSeq.delete(key);
      }, markerLock.withPermits(1)),
      runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
        worktreePath: string,
        setup: Effect.Effect<A, E, R>,
        { recreated, project }: { readonly recreated: boolean; readonly project: Project },
      ) {
        const key = path.resolve(worktreePath);
        const ended = Deferred.makeUnsafe<void>();
        const { waiting } = yield* Quiescence.Quiescence;
        return yield* Effect.uninterruptibleMask(
          Effect.fnUntraced(function* (restore) {
            let runs = recreated;
            for (let other = setupRunning.get(key); other; other = setupRunning.get(key)) {
              yield* restore(waiting(Deferred.await(other.ended)));
              // It cleared the marker if it succeeded. Otherwise this setup runs.
              runs = false;
            }
            setupRunning.set(key, { project, ended, seq: ++markSeq });
            return yield* restore(
              // Another thread may have read the marker before this one's setup finished.
              Effect.flatMap(
                runs ? Effect.succeed(true) : Effect.map(readPending(worktreePath), Boolean),
                (pending) => (pending ? setup : Effect.undefined),
              ),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  setupRunning.delete(key);
                  Deferred.doneUnsafe(ended, Effect.void);
                }),
              ),
            );
          }),
        );
      }),
    };
  }),
).pipe(Layer.provide(WorktreeSetupTracker.layer));

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function* <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath = thread?.worktreePath ?? null;
    if (
      thread === null ||
      worktreePath === null ||
      !isWithinRoot(path, path.resolve(input.cwd ?? worktreePath), worktreePath)
    ) {
      return { input, recover: TerminalCwdRecovery.defaultValue() };
    }
    const statError = (cause: RestoreError) =>
      new TerminalCwdStatError({ cwd: input.cwd ?? worktreePath, detail: cause.message, cause });
    // `recover` runs only for a missing folder, and another checkout may be in this one.
    yield* worktreeRestore.restoreSaved(thread).pipe(Effect.mapError(statError));
    const recover = (error: TerminalCwdNotFoundError) =>
      worktreeRestore.restoreLeased(thread).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("failed to recreate missing worktree", {
            threadId: thread.id,
            worktreePath,
            cause,
          }),
        ),
        Effect.mapError((cause) => (isWorktreeRecoveryConflict(cause) ? statError(cause) : error)),
      );
    // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
    return { input: { ...input, worktreePath }, recover };
  });
});
