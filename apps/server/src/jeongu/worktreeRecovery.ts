import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "../vcs/GitVcsDriverCore.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { isSamePath } from "./reviewTransfer.ts";

/** Where a thread reopens after storage cleanup removes its worktree. */
interface CleanedWorktree {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly commit: string;
}

class WorktreeRecoverySaveError extends Schema.TaggedError<WorktreeRecoverySaveError>()(
  "WorktreeRecoverySaveError",
  { threadId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the commit this thread reopens on.";
  }
}

export class WorktreeRecoveryBranchMovedError extends Schema.TaggedError<WorktreeRecoveryBranchMovedError>()(
  "WorktreeRecoveryBranchMovedError",
  { branch: Schema.String, commit: Schema.String },
) {
  override get message(): string {
    return `Branch '${this.branch}' moved after this thread's worktree was cleaned up at commit ${this.commit}. Nothing was changed. Rename the branch to keep its newer commits, or point it back at that commit, then try again.`;
  }
}

export class WorktreeRecoveryOccupiedError extends Schema.TaggedError<WorktreeRecoveryOccupiedError>()(
  "WorktreeRecoveryOccupiedError",
  { worktreePath: Schema.String, branch: Schema.String, commit: Schema.String },
) {
  override get message(): string {
    return `Another folder or checkout is using ${this.worktreePath} or branch '${this.branch}', so this thread cannot reopen there at commit ${this.commit}. Its files were not changed. Move it elsewhere, with 'git worktree move' if it is a Git worktree, or switch it to another branch, then try again.`;
  }
}

export class WorktreeRecoveryUnverifiedError extends Schema.TaggedError<WorktreeRecoveryUnverifiedError>()(
  "WorktreeRecoveryUnverifiedError",
  { threadId: Schema.String, ref: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `This thread's worktree was cleaned up, but its saved record, its project folder and ${this.ref} do not confirm which commit it was on. Nothing was changed. Restore the original record and commit, then try again.`;
  }
}

const WorktreeRecoveryConflict = Schema.Union([
  WorktreeRecoveryBranchMovedError,
  WorktreeRecoveryOccupiedError,
  WorktreeRecoveryUnverifiedError,
]);
export type WorktreeRecoveryConflict = typeof WorktreeRecoveryConflict.Type;
export const isWorktreeRecoveryConflict = Schema.is(WorktreeRecoveryConflict);

const REF_PREFIX = "refs/t3/worktree-recovery/";
const NO_HOOKS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "hook.reference-transaction.enabled=false",
];

// The row says what to restore and the ref keeps its commit after the branch is gone. The row is
// written first and deleted last, so a ref without a row means the row was lost.
export const makeWorktreeRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Hashed because Git refuses some thread ids and long ones outgrow a Windows path.
  const recoveryRef = Effect.fnUntraced(function* (threadId: ThreadId) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.orDie);
    return `${REF_PREFIX}${Hex.encode(hash)}`;
  });
  // A repository's hooks must not stop a commit from being saved or released.
  // The default output cap fails a listing of about 11,000 saved refs.
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({
      operation: "WorktreeRecovery",
      cwd,
      args: [...NO_HOOKS, ...args],
      env: { LC_ALL: "C" },
      maxOutputBytes: 16 * 1024 * 1024,
    });

  const readRecords = (filter: Statement.Fragment) => sql<CleanedWorktree>`
    SELECT thread_id AS "threadId", project_id AS "projectId", repository,
      worktree_path AS "worktreePath", branch, commit_sha AS "commit"
    FROM jeongu_worktree_recoveries
    WHERE ${filter}
  `;
  const matches = (worktree: CleanedWorktree) => sql`
    project_id = ${worktree.projectId} AND repository = ${worktree.repository}
    AND worktree_path = ${worktree.worktreePath} AND branch = ${worktree.branch}
    AND commit_sha = ${worktree.commit}
  `;
  const recorded = (worktree: CleanedWorktree) =>
    sql`
      SELECT thread_id FROM jeongu_worktree_recoveries
      WHERE thread_id = ${worktree.threadId} AND ${matches(worktree)}
    `.pipe(Effect.map((rows) => rows.length === 1));
  const deleteRecord = (worktree: CleanedWorktree) => sql`
    DELETE FROM jeongu_worktree_recoveries
    WHERE thread_id = ${worktree.threadId} AND ${matches(worktree)}
  `;

  /** Whether a restore still has to retire what an earlier cleanup saved for one of the threads. */
  const hasUnretired = Effect.fn("WorktreeRecovery.hasUnretired")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    cwd: string,
  ) {
    const listed = yield* run(cwd, ["for-each-ref", "--format=%(refname)", REF_PREFIX]);
    const refs = new Set(listed.stdout.split("\n"));
    for (const threadId of threadIds) {
      const rows = yield* sql`
        SELECT thread_id FROM jeongu_worktree_recoveries WHERE thread_id = ${threadId}
      `;
      if (rows.length > 0 || refs.has(yield* recoveryRef(threadId))) return true;
    }
    return false;
  });

  // Never replaces a record or ref: the primary key and the empty old value refuse one that
  // appeared meanwhile. The ref is flushed, because the checkout is deleted on the strength of it.
  const save = Effect.fnUntraced(function* (worktree: CleanedWorktree, ref: string) {
    const { threadId, projectId, repository, worktreePath, branch, commit } = worktree;
    const savedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO jeongu_worktree_recoveries
        (thread_id, project_id, repository, worktree_path, branch, commit_sha, saved_at)
      VALUES (${threadId}, ${projectId}, ${repository}, ${worktreePath}, ${branch}, ${commit},
        ${savedAt})
    `;
    const flush = ["-c", "core.fsync=reference", "-c", "core.fsyncMethod=fsync"];
    yield* run(worktreePath, [...flush, "update-ref", "--no-deref", ref, commit, ""]).pipe(
      Effect.tapError(() => deleteRecord(worktree)),
    );
  });

  // A record or ref that changed since it was saved is evidence for the restore, so both stay.
  const releaseIfKept = Effect.fnUntraced(
    function* (worktree: CleanedWorktree, ref: string) {
      const { worktreePath, commit } = worktree;
      if (!(yield* fileSystem.exists(path.join(worktreePath, ".git")))) return;
      if (!(yield* recorded(worktree))) return;
      yield* run(worktreePath, ["update-ref", "--no-deref", "-d", ref, commit]);
      yield* deleteRecord(worktree);
    },
    (effect, { threadId }) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("could not release a kept worktree's saved commit", { threadId, error }),
      ),
  );

  /** Saves the commit until the scope closes, and for good if the worktree is gone by then. */
  const protect = Effect.fn("WorktreeRecovery.protect")(
    function* (worktree: CleanedWorktree) {
      const ref = yield* recoveryRef(worktree.threadId);
      yield* Effect.acquireRelease(save(worktree, ref), () => releaseIfKept(worktree, ref));
    },
    (effect, { threadId }) =>
      effect.pipe(Effect.mapError((cause) => new WorktreeRecoverySaveError({ threadId, cause }))),
  );

  /** One Git read, so the checked-out branch and the saved ref are seen at the same moment. */
  const stillProtected = Effect.fn("WorktreeRecovery.stillProtected")(function* (
    worktree: CleanedWorktree,
  ) {
    if (!(yield* recorded(worktree))) return false;
    const { branch, commit } = worktree;
    const ref = yield* recoveryRef(worktree.threadId);
    const refs = yield* run(worktree.worktreePath, [
      "for-each-ref",
      "--format=%(HEAD)%(objectname) %(refname)",
      `refs/heads/${worktree.branch}`,
      ref,
    ]);
    const lines = refs.stdout.split("\n");
    return lines.includes(`*${commit} refs/heads/${branch}`) && lines.includes(` ${commit} ${ref}`);
  });

  /** Whether `cwd` belongs to the saved repository, and its path below the checkout's root. */
  const locate = Effect.fnUntraced(function* (cwd: string, { repository }: CleanedWorktree) {
    const args = ["rev-parse", "--path-format=absolute", "--show-prefix", "--git-common-dir"];
    const [prefix, commonDir = ""] = (yield* run(cwd, args)).stdout.split("\n");
    const found = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    const real = yield* Effect.forEach([found, repository], (folder) =>
      fileSystem.realPath(folder),
    );
    return { prefix, sameRepository: isSamePath(real[0]!, real[1]!) };
  });

  /**
   * What cleanup saved for the thread, or for the thread it shares its folder with. Null when there
   * was no such cleanup. `cwd` is the project folder, undefined when it is gone.
   */
  const findSaved = Effect.fn("WorktreeRecovery.findSaved")(function* (
    thread: {
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly branch: string | null;
    },
    cwd: string | undefined,
  ) {
    const ownRef = yield* recoveryRef(thread.id);
    const unverified = (cause?: unknown) =>
      new WorktreeRecoveryUnverifiedError({ threadId: thread.id, ref: ownRef, cause });
    return yield* Effect.gen(function* () {
      const [saved, ...others] = yield* readRecords(
        sql`thread_id = ${thread.id} OR worktree_path = ${thread.worktreePath}`,
      );
      if (saved === undefined) {
        if (cwd === undefined || thread.worktreePath === null || thread.branch === null)
          return null;
        const listed = yield* git
          .execute({
            operation: "WorktreeRecovery.findOrphan",
            cwd,
            args: ["for-each-ref", "--format=%(refname)", ownRef],
            env: { LC_ALL: "C" },
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (listed?.exitCode === 0 && listed.stdout !== "") return yield* unverified();
        if (listed?.exitCode === 0 || isNonRepositoryGitStderr(listed?.stderr ?? "")) return null;
        // Git cannot tell. That stops a recreation from a guess, not a thread in its own checkout.
        if (yield* fileSystem.exists(path.join(thread.worktreePath, ".git"))) return null;
        return yield* unverified();
      }
      if (
        others.length > 0 ||
        cwd === undefined ||
        saved.projectId !== thread.projectId ||
        saved.worktreePath !== thread.worktreePath ||
        saved.branch !== thread.branch ||
        !(yield* locate(cwd, saved)).sameRepository
      )
        return yield* unverified();
      const ref = yield* recoveryRef(saved.threadId);
      const branchRef = `refs/heads/${saved.branch}`;
      const format = "--format=%(objecttype) %(objectname) %(refname)";
      const listed = yield* run(cwd, ["for-each-ref", format, ref, branchRef]);
      const tipOf = (name: string) =>
        listed.stdout.split("\n").find((line) => line.endsWith(` ${name}`));
      const hasRef = tipOf(ref) !== undefined;
      if (hasRef && tipOf(ref) !== `commit ${saved.commit} ${ref}`) return yield* unverified();
      const branchTip = tipOf(branchRef);
      if (branchTip !== undefined && branchTip !== `commit ${saved.commit} ${branchRef}`)
        return yield* new WorktreeRecoveryBranchMovedError(saved);
      return { ...saved, cwd, ref, hasRef };
    }).pipe(
      Effect.mapError((error) => (isWorktreeRecoveryConflict(error) ? error : unverified(error))),
    );
  });
  type SavedWorktree = NonNullable<Effect.Success<ReturnType<typeof findSaved>>>;

  /** Whether the thread's folder is its own checkout again, on its branch at the saved commit. */
  const isRestored = Effect.fn("WorktreeRecovery.isRestored")(
    function* (saved: SavedWorktree) {
      const { prefix, sameRepository } = yield* locate(saved.worktreePath, saved);
      if (prefix !== "" || !sameRepository) return false;
      // Git also lists `<branch>/...`, so the name is compared too.
      const ref = `refs/heads/${saved.branch}`;
      const args = ["for-each-ref", "--format=%(HEAD)%(objectname) %(refname)", ref];
      const { stdout } = yield* run(saved.worktreePath, args);
      return stdout.split("\n").includes(`*${saved.commit} ${ref}`);
    },
    Effect.orElseSucceed(() => false),
  );

  /** Whether Git has the folder on another branch, or the branch in another folder. */
  const isClaimed = Effect.fn("WorktreeRecovery.isClaimed")(function* (saved: SavedWorktree) {
    // Git lists real paths, and the folder itself is gone.
    const parent = path.dirname(saved.worktreePath);
    const realParent = yield* fileSystem.realPath(parent).pipe(Effect.orElseSucceed(() => parent));
    const folder = path.join(realParent, path.basename(saved.worktreePath));
    const listed = yield* run(saved.cwd, ["worktree", "list", "--porcelain"]);
    return listed.stdout.split("\n\n").some((entry) => {
      const [worktree = "", ...attributes] = entry.split("\n");
      return (
        isSamePath(worktree.slice("worktree ".length), folder) !==
        attributes.includes(`branch refs/heads/${saved.branch}`)
      );
    });
  });

  /** Ends the recovery once `isRestored`. Without a ref, an earlier call stopped halfway. */
  const retire = Effect.fn("WorktreeRecovery.retire")(function* (saved: SavedWorktree) {
    if (saved.hasRef)
      yield* run(saved.cwd, ["update-ref", "--no-deref", "-d", saved.ref, saved.commit]);
    yield* deleteRecord(saved);
  }, Effect.uninterruptible);

  const retireUnrestored = Effect.fnUntraced(function* (saved: CleanedWorktree) {
    if (!(yield* recorded(saved))) return;
    const [live] = yield* sql<{ worktreePath: string | null }>`
      SELECT payload_json ->> 'worktreePath' AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${saved.threadId} AND project_id = ${saved.projectId}
        AND deleted_at IS NULL
    `;
    // The thread came back before this ran, so it still reopens on the commit.
    if (isSamePath(live?.worktreePath ?? "", saved.worktreePath)) return;
    const cwd = saved.repository;
    const ref = yield* recoveryRef(saved.threadId);
    // A deleted repository took its refs along.
    const listed = (yield* fileSystem.exists(cwd))
      ? yield* run(cwd, ["for-each-ref", "--format=%(refname)", ref]).pipe(
          Effect.map((result) => result.stdout),
          Effect.catchIf(
            (error) => error.reason === "not_a_repository",
            () => Effect.succeed(""),
          ),
        )
      : "";
    yield* retire({ ...saved, cwd, ref, hasRef: listed !== "" });
  }, Effect.uninterruptible);

  /**
   * Ends the recoveries `findSaved` would read that a queued effect still has to retire, or gave up
   * retiring, because their thread moved or was deleted. Takes the workspace lease of each.
   */
  const retireLeft = Effect.fn("WorktreeRecovery.retireLeft")(
    function* (thread: { readonly id: ThreadId; readonly worktreePath: string | null }) {
      const left = yield* readRecords(sql`
        (thread_id = ${thread.id} OR worktree_path = ${thread.worktreePath}) AND EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = jeongu_worktree_recoveries.thread_id
            AND effect_type = 'worktree-recovery.retire'
            AND (status IN ('pending', 'running') OR (status = 'failed' AND created_at >= saved_at))
            AND ifnull(payload_json ->> 'expectedProjectId', project_id) = project_id
            AND ifnull(payload_json ->> 'expectedWorktreePath', worktree_path) = worktree_path
        )
      `);
      for (const saved of left)
        yield* withWorkspaceLease(path.resolve(saved.worktreePath), retireUnrestored(saved));
    },
    (effect, { id: threadId }) =>
      Effect.catch(effect, (cause) =>
        Effect.flatMap(recoveryRef(threadId), (ref) =>
          Effect.fail(new WorktreeRecoveryUnverifiedError({ threadId, ref, cause })),
        ),
      ),
  );

  return {
    hasUnretired,
    protect,
    stillProtected,
    findSaved,
    isRestored,
    isClaimed,
    retire,
    retireLeft,
  };
});
