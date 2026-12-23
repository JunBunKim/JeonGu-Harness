import * as Effect from "effect/Effect";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/VcsProcess.ts";

export const CHECK_DECLINED = "The destination can no longer run this repository check.";

export const cleanRevision = Effect.fn("automaticDelegation.cleanRevision")(
  function* (git: GitVcsDriver.GitVcsDriver["Service"], cwd: string) {
    const run = (args: string[], maxOutputBytes: number) =>
      git.execute({
        operation: "automaticDelegation.cleanRevision",
        cwd,
        timeoutMs: 3000,
        args: [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args],
        maxOutputBytes,
      });
    const prefix = yield* run(["rev-parse", "--show-prefix"], 1024);
    if (prefix.stdoutTruncated || prefix.stderr || prefix.stdout.trim() !== "") return null;
    const status = yield* run(
      [
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "-z",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      16384,
    );
    if (status.stdoutTruncated || status.stderr !== "") return null;
    const match = /^# branch\.oid ([a-f0-9]{40}(?:[a-f0-9]{24})?)\0(?:# [^\0]*\0)*$/.exec(
      status.stdout,
    );
    if (!match?.[1]) return null;
    // Status ignores assume-unchanged and skip-worktree entries.
    const index = yield* run(["ls-files", "-v", "-z", "--", ":/"], 8 * 1024 * 1024);
    if (index.stdoutTruncated || index.stderr || !index.stdout.endsWith("\0")) return null;
    const entries = index.stdout.slice(0, -1).split("\0");
    if (entries.some((entry) => !entry.startsWith("H "))) return null;
    return match[1];
  },
  Effect.orElseSucceed(() => null),
);
