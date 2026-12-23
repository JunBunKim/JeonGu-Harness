// oxlint-disable effecttsgo/node-builtin-import -- Windows bootstrap must work before the checkout has dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeTimers from "node:timers";
import * as NodePath from "node:path";
import { configureMemory } from "./workload-memory.ts";
import * as NodeTimersPromises from "node:timers/promises";

const kinds = ["test", "check", "setup", "build"] as const;
type Kind = (typeof kinds)[number];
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

function attempt(api: ReturnType<typeof kernel>, prefix: string, kind: Kind) {
  const name = (part: string) => Buffer.from(prefix + part + "\0", "utf16le");
  const mutex = api.CreateMutexW(0n, 0, name("admission"));
  requireSuccess(mutex, "mutex");
  const state = api.WaitForSingleObject(mutex, 0);
  // WAIT_ABANDONED transfers ownership too. Still inspect all four jobs.
  const acquired = state === 0 || state === 128;
  try {
    if (state === 258) return "admission";
    if (!acquired) throw new Error("Cannot acquire the Windows workload mutex.");
    const self = api.GetCurrentProcess();
    const membership = Buffer.alloc(4);
    const accounting = Buffer.alloc(48);
    // Inspect the requested kind last, so admission and assignment share the same handle.
    for (const other of [...kinds.filter((k) => k !== kind), kind]) {
      const job = api.CreateJobObjectW(0n, name(other));
      requireSuccess(job, "job");
      let owner = false;
      try {
        requireSuccess(api.IsProcessInJob(self, job, membership), "membership");
        if (membership.readUInt32LE() !== 0) return;
        requireSuccess(
          api.QueryInformationJobObject(job, 1, accounting, accounting.length, 0n),
          "accounting",
        );
        // TotalProcesses also covers a dying job with no active processes yet to be reaped.
        if (accounting.readUInt32LE(36) !== 0) return other;
        if (other !== kind) continue;
        const limits = Buffer.alloc(144);
        limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        requireSuccess(api.SetInformationJobObject(job, 9, limits, limits.length), "kill on close");
        requireSuccess(api.AssignProcessToJobObject(job, self), "assignment");
        // The OS owns this non-inheritable handle until process exit, including crashes.
        owner = true;
      } finally {
        if (!owner) requireSuccess(api.CloseHandle(job), "release job");
      }
    }
  } finally {
    if (acquired) requireSuccess(api.ReleaseMutex(mutex), "release mutex");
    requireSuccess(api.CloseHandle(mutex), "release handle");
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
  policy.current();
  let last = performance.now();
  // oxlint-disable-next-line effecttsgo/global-timers -- This unref'ed bootstrap watchdog must run before Effect is available.
  const watch = NodeTimers.setInterval(() => {
    try {
      if (performance.now() - last > 3000) throw new Error("Windows memory reading expired.");
      policy.current();
      last = performance.now();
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
  const start = performance.now();
  let waiting = false;
  for (;;) {
    signal?.throwIfAborted();
    if (performance.now() - start >= 60_000)
      throw new Error("JeonGu workload still busy after 60 seconds.");
    const busy = attempt(api, "Global\\JeonGu-work-" + id + "-", kind);
    if (!busy) {
      const root = NodePath.resolve(import.meta.dirname, "../..");
      const linked = NodeFS.lstatSync(NodePath.join(root, ".git"), {
        throwIfNoEntry: false,
      })?.isFile();
      if (!linked && !NodeFS.existsSync(NodePath.join(root, ".t3", "workload-budgets.json")))
        return;
      return startMonitor(api, root);
    }
    if (!waiting && busy !== "admission") {
      process.stderr.write("Waiting for JeonGu " + busy + " on this PC (up to 60 seconds).\n");
      waiting = true;
    }
    await NodeTimersPromises.setTimeout(150, undefined, { signal });
  }
}
