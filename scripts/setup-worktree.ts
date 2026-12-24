// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  checkWorktree,
  done as doneMarker,
  failed as failedMarker,
  managedWindowsWorktree,
  root as worktree,
  running as runningMarker,
  setupDirectory as markerDir,
  setupStatus,
} from "./worktree-checks.ts";
import { sharedStoreRequest, usesSharedStore } from "./shared-store.ts";

const ENV_FILES = [".env", NodePath.join("infra", "relay", ".env")];

const projectRoot = process.env.T3CODE_PROJECT_ROOT;
if (managedWindowsWorktree()) {
  checkWorktree();
  if (!projectRoot)
    throw new Error("Use the authorized project setup action to link environment files.");
  const status = setupStatus();
  // Off by default. A checkout that already has packages keeps the layout it was installed with.
  if (
    process.env.JEONGU_SHARED_DEPENDENCIES === "1" &&
    status === "deferred" &&
    !NodeFS.lstatSync(NodePath.join(worktree, "node_modules"), { throwIfNoEntry: false }) &&
    !usesSharedStore(worktree)
  ) {
    NodeFS.mkdirSync(markerDir, { recursive: true });
    NodeFS.writeFileSync(sharedStoreRequest(worktree), "", { flag: "wx" });
  }
  const layout = usesSharedStore(worktree) ? "shared" : "own";
  try {
    linkEnvironment(projectRoot, true);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EPERM")) throw cause;
    throw new Error(
      "Windows denied the environment link. Check symlink permission before retrying source setup.",
      { cause },
    );
  }
  process.stdout.write(
    `Source ready. Dependency setup: ${status}, ${layout} packages. In PowerShell use & (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts for package commands.\n`,
  );
  process.exit(0);
}

// CI and other checkouts still install on creation and publish the install outcome.
NodeFS.rmSync(doneMarker, { force: true });
NodeFS.rmSync(failedMarker, { force: true });
NodeFS.mkdirSync(markerDir, { recursive: true });
NodeFS.writeFileSync(runningMarker, `${process.pid}\n`);
let failureDetail = "";
process.on("uncaughtExceptionMonitor", (error) => {
  failureDetail = error.stack ?? String(error);
});
process.on("exit", (code) => {
  if (code === 0) NodeFS.writeFileSync(doneMarker, "");
  else NodeFS.writeFileSync(failedMarker, `Setup exited with code ${code}.\n${failureDetail}\n`);
  NodeFS.rmSync(runningMarker, { force: true });
});
// A cancelled setup must still leave a marker, or agents would wait forever.
// During install, the signal goes on to the installer and setup exits when the
// install output closes. Any child the shell leaves behind holds that output
// open, so no marker appears while `vp i` can still write node_modules.
let cancelSignal: NodeJS.Signals | undefined;
let activeInstall: NodeChildProcess.ChildProcess | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    cancelSignal = signal;
    if (activeInstall) activeInstall.kill(signal);
    else process.exit(1);
  });
}

if (!projectRoot) {
  throw new Error("T3CODE_PROJECT_ROOT is not set. Run this through the t3.json setup action.");
}

// Use the shell for Windows vp shims. Unattended installs need pnpm's confirmation
// flag and closed stdin so other prompts fail. A stale lockfile must fail, not be rewritten.
// Pipe output so the failure marker can keep its tail.
const install = NodeChildProcess.spawn("vp i --frozen-lockfile -- --yes", {
  cwd: worktree,
  shell: true,
  stdio: ["ignore", "pipe", "pipe"],
});
activeInstall = install;
let installOutput = "";
for (const [source, target] of [
  [install.stdout, process.stdout],
  [install.stderr, process.stderr],
] as const) {
  source.setEncoding("utf8");
  source.on("data", (chunk: string) => {
    target.write(chunk);
    installOutput = (installOutput + chunk).slice(-8_000);
  });
}
const installStatus = await new Promise<number | null>((resolve) => install.on("close", resolve));
activeInstall = undefined;
if (installStatus !== 0 || cancelSignal) {
  failureDetail = cancelSignal
    ? `Cancelled by ${cancelSignal}.`
    : installOutput.trimEnd().split("\n").slice(-30).join("\n");
  process.exit(installStatus || 1);
}

// pnpm cannot clone or hardlink across filesystems, so a store on another
// device silently turns every worktree install into a full copy.
const storeDir: unknown = JSON.parse(
  NodeFS.readFileSync(NodePath.join(worktree, "node_modules", ".modules.yaml"), "utf8"),
).storeDir;
if (
  typeof storeDir === "string" &&
  NodeFS.statSync(storeDir).dev !== NodeFS.statSync(NodePath.join(worktree, "node_modules")).dev
) {
  process.stderr.write(
    [
      "",
      "WARNING: the pnpm store is on a different filesystem than this worktree.",
      `  store:    ${storeDir}`,
      `  worktree: ${worktree}`,
      "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
      "Fix: put the store on the worktree's filesystem, for example:",
      `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
      "",
      "",
    ].join("\n"),
  );
}

linkEnvironment(projectRoot, false);

function linkEnvironment(sourceRoot: string, preserveLinks: boolean) {
  for (const file of ENV_FILES) {
    const source = NodePath.join(sourceRoot, file);
    const sourceStat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceStat) continue;
    if (!sourceStat.isFile()) {
      process.stderr.write(`Skipping ${file}: ${source} is not a regular file.\n`);
      continue;
    }
    const target = NodePath.join(worktree, file);
    const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink()) continue;
    if (preserveLinks) {
      const parent = NodePath.dirname(target);
      if (NodePath.relative(NodeFS.realpathSync.native(parent), parent)) {
        throw new Error(`Check the redirected parent of ${file} before linking it.`);
      }
      if (existing) {
        const previous = NodePath.resolve(parent, NodeFS.readlinkSync(target));
        if (NodePath.relative(previous, source)) {
          throw new Error(`Check the existing link for ${file}. It points to another checkout.`);
        }
        continue;
      }
    } else if (existing) NodeFS.rmSync(target);
    NodeFS.symlinkSync(source, target);
  }
}
