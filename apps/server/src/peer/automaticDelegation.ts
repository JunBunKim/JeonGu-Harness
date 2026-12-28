import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/VcsProcess.ts";

type Check = NonNullable<OrchestratorMcpDelegateTaskInput["repositoryCheck"]>;
export const CHECK_DECLINED = "The destination can no longer run this repository check.";

export const sameCheck = (expected: Check, actual: Check | null | undefined) =>
  actual?.commit === expected.commit &&
  (expected.kind === "test"
    ? actual.kind === "test" && actual.file === expected.file
    : actual.kind === "references" && actual.symbol === expected.symbol);

export const checkPrompt = (check: Check) => {
  const command =
    check.kind === "references"
      ? `git grep -n -w -F -e "${check.symbol}" ${check.commit} -- apps packages`
      : `node ./node_modules/vite-plus/bin/vp test run ${check.file} --maxWorkers=1`;
  return {
    role: check.kind === "test" ? ("test" as const) : ("research" as const),
    title: check.kind === "test" ? `Test ${check.file}` : `References to ${check.symbol}`,
    task: [
      "Run this single repository check in the current checkout. Do not edit files, fetch, install, launch helpers or change settings.",
      `Before and after, verify git rev-parse HEAD is ${check.commit} and git status --porcelain is empty. If not, stop and report a checkout mismatch. Respect all holds and permission limits.`,
      `Run once from the repository root: ${command}`,
      "Return the commit, exit code, and a short summary of the result. Leave out secrets.",
    ].join("\n"),
  };
};

export const invalidCheck = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const prepareCheck = (input: OrchestratorMcpDelegateTaskInput) => {
  const check = input.repositoryCheck;
  if (!check) return Effect.succeed(input);
  const prompt = checkPrompt(check);
  if (
    !input.clientRequestId ||
    input.task !== undefined ||
    input.gitReview !== undefined ||
    input.proposalReview !== undefined ||
    input.title !== undefined ||
    input.target?.environmentId !== undefined ||
    input.target?.projectId !== undefined ||
    input.isolation === "worktree" ||
    (input.role !== undefined && input.role !== prompt.role)
  ) {
    return Effect.fail(
      invalidCheck(
        "repositoryCheck needs a stable clientRequestId. Omit task, gitReview, proposalReview, title, worktree, conflicting role and explicit destination. For a specific machine use task and target.",
      ),
    );
  }
  return Effect.succeed({ ...input, ...prompt });
};

export const cleanRevision = Effect.fn("automaticDelegation.cleanRevision")(
  function* (git: GitVcsDriver.GitVcsDriver["Service"], cwd: string, file?: string) {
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
    if (
      entries.some((entry) => !entry.startsWith("H ")) ||
      (file && !entries.includes(`H ${file}`))
    )
      return null;
    if (file) {
      const tree = yield* run(["ls-tree", match[1], "--", file], 1024);
      if (!/^100(?:644|755) blob /.test(tree.stdout) || tree.stderr || tree.stdoutTruncated)
        return null;
    }
    return match[1];
  },
  Effect.orElseSucceed(() => null),
);
