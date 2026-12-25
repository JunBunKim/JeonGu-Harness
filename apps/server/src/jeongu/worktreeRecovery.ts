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
    return `refs/t3/worktree-recovery/${Hex.encode(hash)}`;
  });
  const run = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    git.execute({ operation: "WorktreeRecovery", cwd, args, allowNonZeroExit });
  const pinnedCommit = (cwd: string, ref: string) =>
    run(cwd, ["for-each-ref", "--format=%(objectname)", ref]).pipe(
      Effect.map((result) => result.stdout.trim()),
    );

  const forget = Effect.fn("WorktreeRecovery.forget")(function* (threadId: ThreadId, cwd: string) {
    const ref = yield* recoveryRef(threadId);
    if ((yield* pinnedCommit(cwd, ref)) !== "") yield* run(cwd, ["update-ref", "-d", ref]);
    yield* sql`DELETE FROM jeongu_worktree_recoveries WHERE thread_id = ${threadId}`;
  });

  /**
   * Saves the commit until the scope closes, and for good if the worktree is gone by then. False
   * when an earlier cleanup saved a commit that this checkout does not hold: replacing it could
   * lose that commit.
   */
  const protect = Effect.fn("WorktreeRecovery.protect")(
    function* (worktree: CleanedWorktree) {
      const { threadId, worktreePath, commit } = worktree;
      const ref = yield* recoveryRef(threadId);
      const rows = yield* sql<{ readonly commit_sha: string }>`
        SELECT commit_sha FROM jeongu_worktree_recoveries WHERE thread_id = ${threadId}
      `;
      for (const earlier of [rows[0]?.commit_sha, yield* pinnedCommit(worktreePath, ref)]) {
        if (!earlier || earlier === commit) continue;
        const held = yield* run(
          worktreePath,
          ["merge-base", "--is-ancestor", earlier, commit],
          true,
        );
        if (held.exitCode !== 0) return false;
      }
      yield* Effect.addFinalizer(() =>
        fileSystem.exists(path.join(worktreePath, ".git")).pipe(
          Effect.flatMap((kept) => (kept ? forget(threadId, worktreePath) : Effect.void)),
          Effect.catch((error) =>
            Effect.logWarning("could not release a kept worktree's saved commit", {
              threadId,
              error,
            }),
          ),
        ),
      );
      const savedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO jeongu_worktree_recoveries
          (thread_id, project_id, repository, worktree_path, branch, commit_sha, saved_at)
        VALUES (${threadId}, ${worktree.projectId}, ${worktree.repository}, ${worktreePath},
          ${worktree.branch}, ${commit}, ${savedAt})
        ON CONFLICT(thread_id) DO UPDATE SET
          project_id = excluded.project_id, repository = excluded.repository,
          worktree_path = excluded.worktree_path, branch = excluded.branch,
          commit_sha = excluded.commit_sha, saved_at = excluded.saved_at
      `;
      // Flushed, because the checkout is deleted on the strength of this ref.
      yield* run(worktreePath, [
        "-c",
        "core.fsync=reference",
        "-c",
        "core.fsyncMethod=fsync",
        "update-ref",
        ref,
        commit,
      ]);
      return true;
    },
    (effect, { threadId }) =>
      effect.pipe(Effect.mapError((cause) => new WorktreeRecoverySaveError({ threadId, cause }))),
  );

  /** One Git read, so the checked-out branch and the saved ref are seen at the same moment. */
  const stillProtected = Effect.fn("WorktreeRecovery.stillProtected")(function* (
    worktree: CleanedWorktree,
  ) {
    const refs = yield* run(worktree.worktreePath, [
      "for-each-ref",
      "--format=%(HEAD)%(objectname)",
      `refs/heads/${worktree.branch}`,
      yield* recoveryRef(worktree.threadId),
    ]);
    return refs.stdout === `*${worktree.commit}\n ${worktree.commit}\n`;
  });

  return { protect, stillProtected };
});
