import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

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

const REF_PREFIX = "refs/t3/worktree-recovery/";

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
  // The default output cap fails a listing of about 11,000 saved refs.
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({
      operation: "WorktreeRecovery",
      cwd,
      args,
      maxOutputBytes: 16 * 1024 * 1024,
    });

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
    const refs = yield* run(worktree.worktreePath, [
      "for-each-ref",
      "--format=%(HEAD)%(objectname)",
      `refs/heads/${worktree.branch}`,
      yield* recoveryRef(worktree.threadId),
    ]);
    return refs.stdout === `*${worktree.commit}\n ${worktree.commit}\n`;
  });

  return { hasUnretired, protect, stillProtected };
});
