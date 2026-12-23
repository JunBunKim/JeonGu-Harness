// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Git runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const root = NodePath.dirname(import.meta.dirname);
const dotGit = NodePath.join(root, ".git");

export function managedWindowsWorktree() {
  return (
    process.platform === "win32" &&
    !process.env.CI &&
    NodeFS.lstatSync(dotGit, { throwIfNoEntry: false })?.isFile() === true
  );
}

function gitPath(...args: string[]) {
  return NodeFS.realpathSync.native(
    NodeChildProcess.execFileSync("git", ["rev-parse", "--path-format=absolute", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trimEnd(),
  );
}

export function checkWorktree() {
  const local = NodeFS.realpathSync.native(root);
  const hooks = NodePath.join(local, ".vite-hooks", "_");
  if (
    !managedWindowsWorktree() ||
    gitPath("--show-toplevel") !== local ||
    gitPath("--git-dir") === gitPath("--git-common-dir")
  ) {
    throw new Error("Run from a linked Windows checkout with its own Git directory.");
  }
  for (const file of ["pre-commit", "h"]) {
    const path = NodePath.join(hooks, file);
    if (
      !NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
      gitPath("--git-path", "hooks/" + file) !== path
    ) {
      throw new Error("Check the worktree's Git hooks before continuing. No hooks were changed.");
    }
  }
}

function staged() {
  checkWorktree();
  const modules = NodePath.join(root, "node_modules");
  const vp = NodePath.join(modules, "vite-plus", "bin", "vp");
  for (const path of [vp, NodePath.join(modules, "@effect/tsgo/dist/effect-tsgo.cjs")]) {
    if (
      !NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() ||
      !NodeFS.realpathSync.native(path).startsWith(NodePath.join(modules, ".pnpm") + NodePath.sep)
    ) {
      throw new Error(
        "Staged checks need local tools. Prepare dependencies in this worktree first.",
      );
    }
  }
  // A global vp can try to provision tools. Run only the checkout's installed entry.
  const result = NodeChildProcess.spawnSync(process.execPath, [vp, "staged"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, npm_config_verify_deps_before_run: "false" },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (import.meta.main) {
  try {
    process.exitCode = staged();
  } catch (error) {
    process.stderr.write(
      `Commit stopped. ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
