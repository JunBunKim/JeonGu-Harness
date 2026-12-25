// oxlint-disable effecttsgo/node-builtin-import -- Windows bootstrap must work before the checkout has dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeTimers from "node:timers";
import * as NodePath from "node:path";
import { configureMemory } from "./workload-memory.ts";
import * as NodeTimersPromises from "node:timers/promises";

const exclusiveKinds = ["setup", "build"] as const;
// Checkouts on older commits still hold jobs with these names, so they count as active too.
const concurrentKinds = ["test", "check"] as const;
// "install" uses the shared store, whose own lock keeps installs apart. "setup" fills a private one.
type Kind = (typeof exclusiveKinds | typeof concurrentKinds)[number] | "install";
const CONCURRENT_SLOTS = 4;
const slots = Array.from({ length: CONCURRENT_SLOTS }, (_, index) => "slot-" + index);
const workloadJobs = [...exclusiveKinds, ...slots, ...concurrentKinds];
const overlapHeadroomMiB = { physical: 12 * 1024, commit: 16 * 1024 } as const;
const WAIT_MS = 600_000;
// A new job needs about this long to claim its memory, so the next overlapping start waits to see it.
const RAMP_MS = 15_000;
type Argument = number | bigint | Buffer;

// Node 26's built-in FFI is newer than the workspace Node typings.
function kernel() {
  const dll = NodeModule.createRequire(import.meta.url)("node:ffi") as {
    dlopen: <const T extends Record<string, { return: string; arguments: readonly string[] }>>(
      name: string,
      definitions: T,
    ) => {
      functions: {
        [K in keyof T]: (...args: Argument[]) => T[K]["return"] extends "uint64" ? bigint : number;
      };
    };
  };
  const handle = "uint64" as const;
  const u32 = "uint32";
  const buf = "buffer";
  return dll.dlopen("kernel32.dll", {
    K32GetPerformanceInfo: { return: u32, arguments: [buf, u32] },
    CreateMutexW: { return: handle, arguments: [handle, u32, buf] },
    WaitForSingleObject: { return: u32, arguments: [handle, u32] },
    ReleaseMutex: { return: u32, arguments: [handle] },
    CloseHandle: { return: u32, arguments: [handle] },
    CreateJobObjectW: { return: handle, arguments: [handle, buf] },
    QueryInformationJobObject: { return: u32, arguments: [handle, u32, buf, u32, handle] },
    SetInformationJobObject: { return: u32, arguments: [handle, u32, buf, u32] },
    GetCurrentProcess: { return: handle, arguments: [] },
    IsProcessInJob: { return: u32, arguments: [handle, handle, buf] },
    AssignProcessToJobObject: { return: u32, arguments: [handle, handle] },
  }).functions;
}

function requireSuccess(value: number | bigint, operation: string) {
  if (!value)
    throw new Error("JeonGu could not verify Windows workload ownership (" + operation + ").");
}

/** Takes a named mutex without waiting and returns its release. A process that exits gives its mutexes up. */
function tryMutex(api: ReturnType<typeof kernel>, name: string) {
  const mutex = api.CreateMutexW(0n, 0, Buffer.from(name + "\0", "utf16le"));
  requireSuccess(mutex, "mutex");
  const state = api.WaitForSingleObject(mutex, 0);
  // WAIT_ABANDONED transfers ownership too.
  if (state === 0 || state === 128)
    return () => {
      requireSuccess(api.ReleaseMutex(mutex), "release mutex");
      requireSuccess(api.CloseHandle(mutex), "release handle");
    };
  requireSuccess(api.CloseHandle(mutex), "release handle");
  if (state !== 258) throw new Error("Cannot acquire the Windows workload mutex.");
}

const isExclusive = (kind: Kind) => exclusiveKinds.some((job) => job === kind);

/** Picks the job a workload joins, or names what it has to wait for. */
export function admit(
  kind: Kind,
  checkout: string,
  active: ReadonlySet<string>,
  read: () => { physical: number; commit: number },
  claimRamp: () => boolean,
): { join: string } | { busy: string } {
  const exclusive = exclusiveKinds.find((job) => active.has(job));
  if (exclusive) return { busy: exclusive };
  if (active.has(checkout)) return { busy: "this checkout" };
  if (active.has("turn")) return { busy: "a waiting setup/build" };
  const concurrent = [...slots, ...concurrentKinds].filter((job) => active.has(job)).length;
  if (isExclusive(kind)) return concurrent > 0 ? { busy: "test/check" } : { join: kind };
  const slot = slots.find((job) => !active.has(job));
  if (concurrent >= CONCURRENT_SLOTS || !slot) return { busy: "test/check" };
  if (concurrent > 0) {
    const { physical, commit } = read();
    if (!(physical >= overlapHeadroomMiB.physical && commit >= overlapHeadroomMiB.commit))
      return { busy: "memory" };
    if (!claimRamp()) return { busy: "another starting test/check" };
  }
  return { join: slot };
}

function attempt(
  api: ReturnType<typeof kernel>,
  prefix: string,
  kind: Kind,
  checkout: string,
  claimTurn: () => boolean,
) {
  const releaseAdmission = tryMutex(api, prefix + "admission");
  if (!releaseAdmission) return "admission";
  const handles = new Map<string, bigint>();
  const open = (job: string) => {
    const handle =
      handles.get(job) ?? api.CreateJobObjectW(0n, Buffer.from(prefix + job + "\0", "utf16le"));
    requireSuccess(handle, "job");
    handles.set(job, handle);
    return handle;
  };
  try {
    const self = api.GetCurrentProcess();
    const membership = Buffer.alloc(4);
    for (const job of workloadJobs) {
      requireSuccess(api.IsProcessInJob(self, open(job), membership), "membership");
      if (membership.readUInt32LE() !== 0) return;
    }
    const checkoutHandle = open(checkout);
    const accounting = Buffer.alloc(48);
    const active = new Set<string>();
    for (const [job, handle] of handles) {
      requireSuccess(
        api.QueryInformationJobObject(handle, 1, accounting, accounting.length, 0n),
        "accounting",
      );
      // TotalProcesses also covers a dying job with no active processes yet to be reaped.
      if (accounting.readUInt32LE(36) !== 0) active.add(job);
    }
    if (!claimTurn()) active.add("turn");
    const claimRamp = () => {
      const release = tryMutex(api, prefix + "ramp");
      // oxlint-disable-next-line effecttsgo/global-timers -- Bootstrap runs before Effect is available. An exit frees the mutex sooner.
      if (release) NodeTimers.setTimeout(release, RAMP_MS).unref();
      return release !== undefined;
    };
    // Memory is read under the mutex, so two starts cannot both claim the same headroom.
    const admission = admit(kind, checkout, active, () => sample(api), claimRamp);
    if ("busy" in admission) return admission.busy;
    const workload = open(admission.join);
    // Only the workload job kills on close. If its assignment fails, closing both handles must not end this process.
    requireSuccess(api.AssignProcessToJobObject(checkoutHandle, self), "checkout assignment");
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    requireSuccess(
      api.SetInformationJobObject(workload, 9, limits, limits.length),
      "kill on close",
    );
    requireSuccess(api.AssignProcessToJobObject(workload, self), "assignment");
    // The OS owns these non-inheritable handles until process exit, including crashes.
    handles.delete(checkout);
    handles.delete(admission.join);
  } finally {
    for (const handle of handles.values()) requireSuccess(api.CloseHandle(handle), "release job");
    releaseAdmission();
  }
}

function sample(api: ReturnType<typeof kernel>) {
  const start = performance.now();
  const data = Buffer.alloc(104);
  if (!api.K32GetPerformanceInfo(data, data.length))
    throw new Error("Unable to read Windows memory.");
  const pages = (offset: number) => Number(data.readBigUInt64LE(offset));
  const scale = pages(80) / 1024 ** 2;
  return {
    physical: pages(40) * scale,
    commit: (pages(16) - pages(8)) * scale,
    elapsed: performance.now() - start,
  };
}

function startMonitor(api: ReturnType<typeof kernel>, root: string) {
  const policy = configureMemory(root, () => sample(api));
  policy.current(true);
  // oxlint-disable-next-line effecttsgo/global-timers -- This unref'ed bootstrap watchdog must run before Effect is available.
  const watch = NodeTimers.setInterval(() => {
    try {
      policy.current();
    } catch (cause) {
      process.stderr.write(
        (cause instanceof Error ? cause.message : "Unavailable Windows memory reading.") + "\n",
      );
      process.exit(1);
    }
  }, 500);
  watch.unref();
  return policy;
}

function checkoutJob(root: string) {
  let path = root;
  try {
    path = NodeFS.realpathSync.native(root);
  } catch {
    // An unresolvable root still identifies this checkout.
  }
  const hash = NodeCrypto.createHash("sha256").update(path.toLowerCase()).digest("hex");
  return "wt-" + hash.slice(0, 16);
}

export async function waitForAdmission(attempt: () => string | undefined, signal?: AbortSignal) {
  const start = performance.now();
  let waiting = false;
  for (;;) {
    signal?.throwIfAborted();
    const busy = attempt();
    if (!busy) return;
    if (performance.now() - start >= WAIT_MS)
      throw new Error("JeonGu workload still busy after 10 minutes (" + busy + ").");
    if (!waiting && busy !== "admission") {
      process.stderr.write(
        "JeonGu is waiting up to 10 minutes. Busy on this PC: " +
          busy +
          ". It starts by itself. Don't stop, retry or wrap this command.\n",
      );
      waiting = true;
    }
    await NodeTimersPromises.setTimeout(150, undefined, { signal });
  }
}

/** Holds the store across one install. Other installs and failed readiness checks wait for it. */
export async function lockStore(store: string, signal?: AbortSignal): Promise<Disposable> {
  const api = kernel();
  const id = NodeCrypto.createHash("sha256").update(store.toLowerCase()).digest("hex");
  let release: ReturnType<typeof tryMutex>;
  await waitForAdmission(() => {
    release = tryMutex(api, "Global\\JeonGu-store-" + id);
    return release ? undefined : "shared packages";
  }, signal);
  return { [Symbol.dispose]: () => release?.() };
}

export async function enterWorkload(kind: Kind, signal?: AbortSignal) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Bootstrap runs before Effect and HostProcess are available.
  const { platform, arch } = process;
  if (platform !== "win32" || process.env.CI) return;
  if (arch !== "x64" && arch !== "arm64")
    throw new Error("JeonGu workload tracking needs 64-bit Windows.");
  const id = NodeCrypto.createHash("sha256")
    .update(NodeOS.userInfo().homedir.toLowerCase())
    .digest("hex");
  const api = kernel();
  const root = NodePath.resolve(import.meta.dirname, "../..");
  const checkout = checkoutJob(root);
  const prefix = "Global\\JeonGu-work-" + id + "-";
  let turn: ReturnType<typeof tryMutex>;
  // Setup and build keep their turn while they wait, so a stream of new tests cannot starve them.
  const claimTurn = () => {
    const claimed = turn ?? tryMutex(api, prefix + "turn");
    if (isExclusive(kind)) turn = claimed;
    else claimed?.();
    return claimed !== undefined;
  };
  try {
    await waitForAdmission(() => attempt(api, prefix, kind, checkout, claimTurn), signal);
  } finally {
    turn?.();
  }
  return startMonitor(api, root);
}
