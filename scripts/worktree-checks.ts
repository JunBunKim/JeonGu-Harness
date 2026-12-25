// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Git runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { lockStore } from "./lib/windows-workload.ts";
import { inspectDependencies } from "./readiness.ts";
import { isInside, sharedStore, usesSharedStore } from "./shared-store.ts";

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
  const path = NodeChildProcess.execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", ...args],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).trimEnd();
  return NodeFS.existsSync(path) ? NodeFS.realpathSync.native(path) : undefined;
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
  const checkHooks = "Check the worktree's Git hooks before continuing. No hooks were changed.";
  const stagedHook = NodePath.join(local, ".vite-hooks", "pre-commit");
  if (!NodeFS.lstatSync(stagedHook, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(checkHooks);
  }
  for (const file of ["pre-commit", "h"]) {
    const path = NodePath.join(hooks, file);
    if (
      !NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
      gitPath("--git-path", "hooks/" + file) !== path
    ) {
      throw new Error(checkHooks);
    }
  }
}

export const setupDirectory = NodePath.join(root, ".t3");
export const running = NodePath.join(setupDirectory, "setup-running");
export const failed = NodePath.join(setupDirectory, "setup-failed");
export const done = NodePath.join(setupDirectory, "setup-done");
export const recovery =
  "Inspect .t3/setup-running and .t3/setup-failed. Preserve the files and request an authorized repair or use a fresh worktree. No automatic retry.";

export function marker(path: string) {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(recovery);
  return true;
}

// An owner publishes the marker exclusively and renames it to done or failed on exit.
// A legacy setup may also remove its running marker while we read it.
export function setupStatus() {
  const dir = NodeFS.lstatSync(setupDirectory, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new Error("Redirected setup directory. " + recovery);
  if (marker(running)) {
    try {
      const pid = NodeFS.readFileSync(running, "utf8").trim();
      if (!pid) {
        const stat = NodeFS.lstatSync(running);
        // oxlint-disable-next-line effecttsgo/global-date -- Git needs to detect an abandoned marker before Effect is installed.
        return Date.now() - stat.mtimeMs < 30_000 ? "starting" : "interrupted";
      }
      if (!/^[1-9]\d*$/.test(pid)) return "interrupted";
      process.kill(Number(pid), 0);
      return "running";
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "EPERM") return "running";
      if (marker(running)) return "interrupted";
    }
  }
  if (marker(failed)) return "failed";
  return marker(done) ? "pending verification" : "deferred";
}

/** Another checkout's install briefly changes shared packages, so only a failure under the store lock is real. */
export async function inspectInstall(signal?: AbortSignal) {
  try {
    return inspectDependencies(root);
  } catch (cause) {
    if (!usesSharedStore(root)) throw cause;
    using _store = await lockStore(sharedStore(root), signal);
    return inspectDependencies(root);
  }
}

async function staged() {
  checkWorktree();
  const status = setupStatus();
  if (status === "running" || status === "starting") {
    throw new Error("Wait for setup to finish before committing.");
  }
  if (status === "interrupted" || status === "failed") throw new Error(recovery);
  const modules = NodePath.join(root, "node_modules");
  const vp = NodePath.join(modules, "vite-plus", "bin", "vp");
  // Tools outside the checkout run only if the whole install, links included, matches its lockfile.
  const shared = usesSharedStore(root) && (await inspectInstall()) === "ready";
  const packages = shared
    ? NodePath.join(sharedStore(root), "links")
    : NodePath.join(modules, ".pnpm");
  for (const [pkg, file] of [
    ["vite-plus", NodePath.join("bin", "vp")],
    ["@effect/tsgo", NodePath.join("dist", "effect-tsgo.cjs")],
  ] as const) {
    const link = NodePath.join(modules, pkg);
    const path = NodePath.join(link, file);
    const pkgDir = NodeFS.existsSync(link) ? NodeFS.realpathSync.native(link) : "";
    const expected = pkgDir ? NodePath.join(pkgDir, file) : "";
    if (
      !pkgDir ||
      !isInside(packages, pkgDir) ||
      !NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
      NodePath.relative(NodeFS.realpathSync.native(path), expected) !== ""
    ) {
      throw new Error(
        "Staged checks need local tools. In PowerShell use & (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts with your test command first.",
      );
    }
  }
  // A global vp can try to provision tools. Run only the checkout's installed entry.
  const result = NodeChildProcess.spawnSync(process.execPath, [vp, "staged"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, pnpm_config_verify_deps_before_run: "error" },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (import.meta.main === undefined)
  throw new Error("Use the Node version specified in package.json.");
if (import.meta.main) {
  try {
    process.exitCode = await staged();
  } catch (error) {
    process.stderr.write(
      `Commit stopped. ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
