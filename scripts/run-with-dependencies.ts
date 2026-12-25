// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- This entry point must work before dependencies exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enterWorkload, lockStore } from "./lib/windows-workload.ts";
import {
  checkWorktree,
  done,
  failed,
  inspectInstall,
  managedWindowsWorktree,
  marker,
  recovery,
  root,
  running,
  setupDirectory as dir,
  setupStatus,
} from "./worktree-checks.ts";
import { inspectDependencies, recordDependencies } from "./readiness.ts";
import { sharedInstallSettings, sharedStore, usesSharedStore } from "./shared-store.ts";

const localVp = NodePath.join(root, "node_modules", "vite-plus", "bin", "vp");
// Internal steps of one authorized install. Only this script starts them.
const QUEUE = "--internal-queue-install";
const INSTALL = "--internal-own-install";

function busy() {
  const status = setupStatus();
  if (status === "failed") throw new Error(recovery);
  if (status === "interrupted") throw new Error("Stale setup marker. " + recovery);
  return status === "starting" || status === "running";
}

// Watch first, then recheck. The owner may have exited between detecting contention and subscribing.
function waitForOwner(cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  return new Promise<void>((resolve, reject) => {
    const watcher = NodeFS.watch(dir, check);
    let finished = false;
    watcher.on("close", () => finish(new Error(recovery)));
    function finish(error?: unknown) {
      if (finished) return;
      finished = true;
      watcher.close();
      signal.removeEventListener("abort", check);
      if (error) reject(error);
      else resolve();
    }
    function check() {
      try {
        cancel.throwIfAborted();
        if (!busy()) finish();
        else if (signal.aborted) {
          throw new Error(
            "Setup is still running. Wait for it to finish, then run your task again.",
          );
        }
      } catch (cause) {
        finish(cause);
      }
    }
    watcher.on("error", finish);
    signal.addEventListener("abort", check, { once: true });
    check();
  });
}

async function execute(
  file: string,
  args: string[],
  signal: AbortSignal,
  { install = false, step = false, cwd = root } = {},
) {
  signal.throwIfAborted();
  const env =
    install && usesSharedStore(root)
      ? sharedInstallSettings(process.env, root)
      : { ...process.env };
  if (managedWindowsWorktree()) {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = [NodePath.dirname(process.execPath), env[pathKey]]
      .filter(Boolean)
      .join(NodePath.delimiter);
    env.pnpm_config_verify_deps_before_run = "error";
    delete env.JEONGU_INSTALL_OWNER;
  }
  if (install) {
    // The dispatcher is tracked. Do not let vp config rewrite the shared Git configuration.
    Object.assign(env, { JEONGU_INSTALL_OWNER: String(process.pid), VP_GIT_HOOKS: "0" });
  }
  const child = NodeChildProcess.spawn(file, args, {
    cwd,
    env,
    shell: false,
    stdio: install || step ? ["ignore", "inherit", "inherit"] : "inherit",
  });
  const forceStop = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return;
    if (process.platform === "win32") {
      const stop = NodeChildProcess.spawnSync(
        NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        { stdio: "ignore", timeout: 5000 },
      );
      if (stop.status !== 0) child.kill();
    } else child.kill("SIGKILL");
  };
  let deadline: AbortSignal | undefined;
  const cancel = () => {
    if (install) return forceStop();
    // Ctrl+C already reaches the foreground task. Allow dev --share's 10s unmap and process teardown.
    // An install step also hears the console close. Let it stop pnpm and record the failure.
    if (signal.reason !== "SIGINT" && !step) {
      if (process.platform === "win32") return forceStop();
      child.kill(signal.reason === "SIGHUP" ? "SIGHUP" : "SIGTERM");
    }
    deadline = AbortSignal.timeout(15_000);
    deadline.addEventListener("abort", forceStop, { once: true });
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, name) => {
        resolve(code ?? (name ? 128 + NodeOS.constants.signals[name] : 1));
      });
    });
  } finally {
    deadline?.removeEventListener("abort", forceStop);
    signal.removeEventListener("abort", cancel);
  }
}

async function verifyOutcome(signal: AbortSignal) {
  if (busy()) await waitForOwner(signal);
  if ((await inspectInstall(signal)) !== "ready") throw new Error(recovery);
}

const runStep = (step: string, signal: AbortSignal) =>
  execute(process.execPath, [import.meta.filename, step], signal, { step: true });

/**
 * Installs in two processes. The first waits for its workload job and only watches memory. The
 * second inherits that job, so its long synchronous checks cannot stall the watch, and ends with it.
 */
async function prepare(authorized: boolean, signal: AbortSignal, owner = false) {
  checkWorktree();
  if (busy() || marker(done)) return verifyOutcome(signal);
  // Another caller can start installing between checking the marker and reading the metadata.
  try {
    if ((await inspectInstall(signal)) === "ready" && !busy()) return;
  } catch (cause) {
    if (!busy() && !marker(done)) throw cause;
    return verifyOutcome(signal);
  }
  if (busy() || marker(done)) return verifyOutcome(signal);
  if (!authorized)
    throw new Error(
      "Missing dependencies. If installation is authorized, put --allow-install before your task.",
    );
  // Refuse a wrong store or conflicting pnpm settings before recording a failed setup.
  const shared = usesSharedStore(root);
  if (shared) sharedInstallSettings(process.env, root);
  if (!owner) {
    if ((await runStep(QUEUE, signal)) !== 0) throw new Error("Setup did not finish.");
    return;
  }

  // Nothing is recorded until the install can start, so a cancelled wait leaves nothing to repair.
  using _store = shared ? await lockStore(sharedStore(root), signal) : undefined;
  NodeFS.mkdirSync(dir, { recursive: true });
  signal.throwIfAborted();
  try {
    NodeFS.writeFileSync(running, String(process.pid) + "\n", { flag: "wx" });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    return verifyOutcome(signal);
  }
  let success = false;
  try {
    if (marker(failed)) throw new Error(recovery);
    if (inspectDependencies(root) === "missing") {
      if (marker(done)) throw new Error(recovery);
      const status = await execute("vp.exe", ["i", "--frozen-lockfile", "--", "--yes"], signal, {
        install: true,
      });
      signal.throwIfAborted();
      if (status !== 0) throw new Error(`Setup exited with code ${status}. ${recovery}`);
      checkWorktree();
      recordDependencies(root);
      if (inspectDependencies(root) !== "ready") throw new Error(recovery);
    }
    success = true;
  } finally {
    NodeFS.renameSync(running, success ? done : failed);
  }
}

export async function run(args: string[], signal: AbortSignal) {
  if (args[0] === QUEUE) {
    await enterWorkload(usesSharedStore(root) ? "install" : "setup", signal);
    return runStep(INSTALL, signal);
  }
  if (args[0] === INSTALL) {
    await prepare(true, signal, true);
    return 0;
  }
  const authorized = args[0] === "--allow-install";
  const task = authorized ? args.slice(1) : args;
  let cwd = root;
  if (task[0] === "--dir") {
    const app = task[1];
    if ((app !== "apps/mobile" && app !== "apps/mobile-nitro") || task[2] !== "run") {
      throw new Error("Use --dir apps/mobile or --dir apps/mobile-nitro before run.");
    }
    cwd = NodePath.join(root, app);
    if (NodePath.relative(NodeFS.realpathSync.native(cwd), cwd) !== "") {
      throw new Error("Redirected mobile directory.");
    }
  }
  const command = task[0] === "--dir" ? task.slice(2) : task;
  if (
    !["test", "run", "dev", "build", "exec", "check", "lint", "fmt"].includes(command[0] ?? "") ||
    (command[0] === "run" && (!command[1] || ["i", "install"].includes(command[1]))) ||
    (command[0] === "exec" &&
      (!command[1] ||
        command[1].startsWith("-") ||
        /^(?:vp|pnpm)(?:[.]exe|[.]cmd)?$/i.test(NodePath.basename(command[1]))))
  ) {
    throw new Error(
      "Expected a test, build or development command. PowerShell: & (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts test run",
    );
  }
  if (!managedWindowsWorktree()) {
    return execute(process.platform === "win32" ? "vp.exe" : "vp", command, signal, { cwd });
  }
  await prepare(authorized, signal);
  const viteDir = NodeFS.realpathSync.native(NodePath.join(root, "node_modules", "vite-plus"));
  const expectedVp = NodePath.join(viteDir, "bin", "vp");
  if (
    !NodeFS.lstatSync(localVp, { throwIfNoEntry: false })?.isFile() ||
    NodePath.relative(NodeFS.realpathSync.native(localVp), expectedVp) !== ""
  ) {
    throw new Error(recovery);
  }
  return execute(process.execPath, [localVp, ...command], signal, { cwd });
}

if (import.meta.main) {
  const stop = new AbortController();
  for (const name of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
    // A second Ctrl+C must not restore the default exit while the child is cleaning up.
    process.on(name, () => stop.abort(name));
  }
  try {
    process.exitCode = await run(process.argv.slice(2), stop.signal);
  } catch (error) {
    process.stderr.write(
      `Dependency check stopped. ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
