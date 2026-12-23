// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- the escapee poll runs outside the Effect runtime.
import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32";
const NTDLL = "t3-ntdll";
// AssignProcessToJobObject needs the first two rights, GetProcessTimes and
// NtQueryInformationProcess the third, and WaitForSingleObject the fourth.
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x0010_0000;
const PROCESS_ACCESS =
  PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
const TH32CS_SNAPPROCESS = 0x2;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;
const JOB_BASIC_ACCOUNTING = 1;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags at 16, ProcessMemoryLimit at 112,
// JobMemoryLimit at 120, PeakProcessMemoryUsed at 128, PeakJobMemoryUsed at 136.
const JOB_EXTENDED_LIMITS = 9;
const EXTENDED_LIMITS_SIZE = 144;
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: ActiveProcesses at 40.
const BASIC_ACCOUNTING_SIZE = 48;
// PROCESS_BASIC_INFORMATION: UniqueProcessId at 32, InheritedFromUniqueProcessId at 40.
const PROCESS_BASIC_INFORMATION_SIZE = 48;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const CURRENT_PROCESS = -1n;

export const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0100;
export const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0200;
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
export const JOB_LIMIT_FLAGS =
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
  JOB_OBJECT_LIMIT_PROCESS_MEMORY |
  JOB_OBJECT_LIMIT_JOB_MEMORY;

export interface WindowsJobLimits {
  readonly processMemoryMiB: number;
  readonly jobMemoryMiB: number;
}

/** jbk's caps (12 December 2026): a real apps/server typecheck commits about 5.8 GiB per process. */
export const ANTIGRAVITY_JOB_LIMITS: WindowsJobLimits = {
  processMemoryMiB: 8192,
  jobMemoryMiB: 16384,
};

/** SPIKE-1 (18 Dec 2026): matches Antigravity's zero-false-OOM envelope on a 32 GiB host. */
export const CLAUDE_JOB_LIMITS: WindowsJobLimits = { processMemoryMiB: 8192, jobMemoryMiB: 16384 };

/** SPIKE-1 (18 Dec 2026): 20 GiB job cap fits two concurrent turns in shared Codex app-server. */
export const CODEX_JOB_LIMITS: WindowsJobLimits = { processMemoryMiB: 8192, jobMemoryMiB: 20480 };

const POLL_INTERVAL_MS = 250;
const WARNING_INTERVAL_MS = 60_000;
const MiB = 1024n * 1024n;
const FILETIME_EPOCH_DIFF_100NS = 116_444_736_000_000_000n;

export interface WindowsJobWarning {
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface WindowsJobStopDetails {
  readonly pid: number;
  readonly started?: string | undefined;
  readonly parent?: number | undefined;
  readonly parentImage?: string | undefined;
  readonly pids: ReadonlyArray<number>;
  readonly peakProcessMiB?: number | undefined;
  readonly peakJobMiB?: number | undefined;
  readonly capped: boolean;
}

export interface WindowsJobLimitReadback {
  readonly flags: number;
  readonly processMemoryLimit: bigint;
  readonly jobMemoryLimit: bigint;
  readonly peakProcessMemoryUsed: bigint;
  readonly peakJobMemoryUsed: bigint;
}

/** The Win32 calls the job layer makes. Handles are bigints; 0n means the call failed. */
export interface WindowsJobNative {
  readonly createJob: () => bigint;
  /** 0 when applied, otherwise the Win32 error. */
  readonly setLimits: (
    job: bigint,
    flags: number,
    processBytes: bigint,
    jobBytes: bigint,
  ) => number;
  readonly queryLimits: (job: bigint) => WindowsJobLimitReadback | undefined;
  readonly activeProcesses: (job: bigint) => number | undefined;
  readonly jobPids?: (job: bigint) => ReadonlyArray<number>;
  readonly openProcess: (pid: number) => bigint;
  readonly processTimes: (process: bigint) => { created: bigint; exited: bigint } | undefined;
  /** What the kernel says this handle is: its pid and the pid it inherited from. */
  readonly processIdentity: (process: bigint) => { pid: number; parentPid: number } | undefined;
  /** Full Win32 image path for a pid, or undefined when inaccessible. */
  readonly processImage?: (pid: number) => string | undefined;
  readonly isProcessInJob: (process: bigint, job: bigint) => boolean | undefined;
  /** 0 when assigned, otherwise the Win32 error. */
  readonly assign: (job: bigint, process: bigint) => number;
  readonly hasExited: (process: bigint) => boolean;
  readonly terminateJob: (job: bigint) => void;
  readonly closeHandle: (handle: bigint) => void;
  /** Every running process's parent pid, or undefined when the list cannot be read. */
  readonly processParents: () => Map<number, number> | undefined;
  readonly currentHandleCount: () => number | undefined;
}

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    loaded.open({ library: NTDLL, path: "ntdll.dll" });
    ffi = loaded;
  }
  return ffi;
};

type NativeArgument = bigint | number | Buffer;

/**
 * Calls `funcName` with bigints as 64-bit values, numbers as DWORDs and buffers as pointers to
 * their own memory, so out-parameters land in the Buffer. ffi-rs `restorePointer` would leak
 * about 780 bytes per read even after `freePointer`, too much for a poll four times a second.
 */
const invoke = (
  library: string,
  funcName: string,
  args: ReadonlyArray<NativeArgument>,
  returns: "i32" | "u32" | "handle",
  errno = false,
) => {
  const { DataType, load } = loadFfi();
  return load({
    library,
    funcName,
    retType:
      returns === "handle" ? DataType.BigInt : returns === "u32" ? DataType.U32 : DataType.I32,
    paramsType: args.map((arg) =>
      Buffer.isBuffer(arg)
        ? DataType.U8Array
        : typeof arg === "bigint"
          ? DataType.BigInt
          : DataType.U32,
    ),
    paramsValue: [...args],
    ...(errno ? { errno: true } : {}),
  }) as unknown;
};

const callOk = (library: string, funcName: string, args: ReadonlyArray<NativeArgument>) =>
  invoke(library, funcName, args, "i32") !== 0;

/** Calls a BOOL function and returns 0 on success or GetLastError on failure. */
const callError = (funcName: string, args: ReadonlyArray<NativeArgument>) => {
  const { value, errnoCode } = invoke(KERNEL32, funcName, args, "i32", true) as {
    value: number;
    errnoCode: number;
  };
  return value !== 0 ? 0 : errnoCode || -1;
};

const validHandle = (handle: bigint) =>
  handle !== 0n && handle !== -1n && handle !== 0xffff_ffff_ffff_ffffn;

/** Lists processes through one reused entry buffer. */
const processParents = (): Map<number, number> | undefined => {
  const snapshot = invoke(
    KERNEL32,
    "CreateToolhelp32Snapshot",
    [TH32CS_SNAPPROCESS, 0],
    "handle",
  ) as bigint;
  if (!validHandle(snapshot)) return undefined;
  try {
    const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
    entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
    const parents = new Map<number, number>();
    if (!callOk(KERNEL32, "Process32FirstW", [snapshot, entry])) return undefined;
    do parents.set(entry.readUInt32LE(8), entry.readUInt32LE(32));
    while (callOk(KERNEL32, "Process32NextW", [snapshot, entry]));
    return parents;
  } finally {
    invoke(KERNEL32, "CloseHandle", [snapshot], "i32");
  }
};

let realNative: WindowsJobNative | undefined;

/** The real kernel32/ntdll calls. Loads ffi-rs on first use. */
export function windowsJobNative(): WindowsJobNative {
  realNative ??= {
    createJob: () => invoke(KERNEL32, "CreateJobObjectW", [0n, 0n], "handle") as bigint,
    setLimits: (job, flags, processBytes, jobBytes) => {
      const info = Buffer.alloc(EXTENDED_LIMITS_SIZE);
      info.writeUInt32LE(flags, 16);
      info.writeBigUInt64LE(processBytes, 112);
      info.writeBigUInt64LE(jobBytes, 120);
      return callError("SetInformationJobObject", [
        job,
        JOB_EXTENDED_LIMITS,
        info,
        EXTENDED_LIMITS_SIZE,
      ]);
    },
    queryLimits: (job) => {
      const info = Buffer.alloc(EXTENDED_LIMITS_SIZE);
      if (
        !callOk(KERNEL32, "QueryInformationJobObject", [
          job,
          JOB_EXTENDED_LIMITS,
          info,
          EXTENDED_LIMITS_SIZE,
          0n,
        ])
      ) {
        return undefined;
      }
      return {
        flags: info.readUInt32LE(16),
        processMemoryLimit: info.readBigUInt64LE(112),
        jobMemoryLimit: info.readBigUInt64LE(120),
        peakProcessMemoryUsed: info.readBigUInt64LE(128),
        peakJobMemoryUsed: info.readBigUInt64LE(136),
      };
    },
    activeProcesses: (job) => {
      const info = Buffer.alloc(BASIC_ACCOUNTING_SIZE);
      return callOk(KERNEL32, "QueryInformationJobObject", [
        job,
        JOB_BASIC_ACCOUNTING,
        info,
        BASIC_ACCOUNTING_SIZE,
        0n,
      ])
        ? info.readUInt32LE(40)
        : undefined;
    },
    openProcess: (pid) =>
      invoke(KERNEL32, "OpenProcess", [PROCESS_ACCESS, 0, pid], "handle") as bigint,
    processTimes: (process) => {
      const times = [0, 1, 2, 3].map(() => Buffer.alloc(8));
      if (!callOk(KERNEL32, "GetProcessTimes", [process, ...times])) return undefined;
      return { created: times[0]!.readBigUInt64LE(0), exited: times[1]!.readBigUInt64LE(0) };
    },
    processIdentity: (process) => {
      const info = Buffer.alloc(PROCESS_BASIC_INFORMATION_SIZE);
      const returned = Buffer.alloc(4);
      const status = invoke(
        NTDLL,
        "NtQueryInformationProcess",
        [process, 0, info, PROCESS_BASIC_INFORMATION_SIZE, returned],
        "i32",
      );
      if (status !== 0) return undefined;
      return {
        pid: Number(info.readBigUInt64LE(32)),
        parentPid: Number(info.readBigUInt64LE(40)),
      };
    },
    processImage: (pid) => {
      const handle = invoke(
        KERNEL32,
        "OpenProcess",
        [PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
        "handle",
      ) as bigint;
      if (!validHandle(handle)) return undefined;
      try {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(4096, 0);
        const buffer = Buffer.alloc(8192);
        if (!callOk(KERNEL32, "QueryFullProcessImageNameW", [handle, 0, buffer, size])) {
          return undefined;
        }
        const length = size.readUInt32LE(0);
        return length > 0 && length <= 4096
          ? buffer.subarray(0, length * 2).toString("utf16le")
          : undefined;
      } finally {
        invoke(KERNEL32, "CloseHandle", [handle], "i32");
      }
    },
    isProcessInJob: (process, job) => {
      const result = Buffer.alloc(4);
      return callOk(KERNEL32, "IsProcessInJob", [process, job, result])
        ? result.readInt32LE(0) !== 0
        : undefined;
    },
    assign: (job, process) => callError("AssignProcessToJobObject", [job, process]),
    hasExited: (process) => {
      const waited = invoke(KERNEL32, "WaitForSingleObject", [process, 0], "u32") as number;
      if (waited === WAIT_OBJECT_0) return true;
      if (waited === WAIT_TIMEOUT) return false;
      const times = realNative!.processTimes(process);
      return times !== undefined && times.exited !== 0n;
    },
    terminateJob: (job) => {
      invoke(KERNEL32, "TerminateJobObject", [job, 1], "i32");
    },
    closeHandle: (handle) => {
      invoke(KERNEL32, "CloseHandle", [handle], "i32");
    },
    processParents,
    currentHandleCount: () => {
      const count = Buffer.alloc(4);
      return callOk(KERNEL32, "GetProcessHandleCount", [CURRENT_PROCESS, count])
        ? count.readUInt32LE(0)
        : undefined;
    },
    jobPids: (job) => {
      // JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
      let capacity = 64;
      while (capacity <= 65536) {
        const buffer = Buffer.alloc(8 + capacity * 8);
        const ok = callOk(KERNEL32, "QueryInformationJobObject", [
          job,
          3,
          buffer,
          buffer.length,
          0n,
        ]);
        const assigned = buffer.readUInt32LE(0);
        const count = buffer.readUInt32LE(4);
        if (assigned > capacity) {
          capacity = assigned;
          continue;
        }
        if (!ok || count > capacity) break;
        return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
      }
      return [];
    },
  };
  return realNative;
}

export interface WindowsJobHoldOptions {
  /** Memory limits, kill-on-close and escapee adoption; without them the job only ends work on stop. */
  readonly limits?: WindowsJobLimits | undefined;
  /** Kill job processes when the job handle closes; defaults to true on stock jobs, false for survivesRestart launches. */
  readonly killOnClose?: boolean | undefined;
  /** Scan existing descendants via Toolhelp snapshot on stock hold; false skips the snapshot for freshly spawned commands. */
  readonly adoptExisting?: boolean | undefined;
}

export interface WindowsJobTracked {
  readonly pid: number;
  readonly created: bigint;
  readonly job: "main" | "escape";
}

export interface WindowsJobSession {
  /** Whether memory limits hold this session (false for a stock or fallback job). */
  readonly capped: boolean;
  /**
   * Puts another process, and what it has started so far, under the session's limits and `end`.
   * For one the server starts on the agent's behalf, such as an MCP server: it is not the agent's
   * descendant, so adoption never finds it. False when it could not join or the session has ended.
   */
  readonly add: (pid: number) => boolean;
  /** Ends every process in the session's jobs. Safe to call more than once. */
  readonly end: () => void;
  /** Clears kill-on-close and closes the job handle without terminating surviving children. */
  readonly release?: () => void;
  /** Processes in the session's jobs now, or none once it has been ended. */
  readonly pids: () => ReadonlyArray<number>;
  readonly inspect: () => {
    readonly mainJob: bigint;
    readonly escapeJobs: ReadonlyArray<bigint>;
    readonly tracked: ReadonlyArray<WindowsJobTracked>;
  };
}

export interface WindowsJobManager {
  /** Puts a running process and what it has started so far in a job; undefined when it cannot. */
  readonly hold: (pid: number, options?: WindowsJobHoldOptions) => WindowsJobSession | undefined;
  /** Whether the shared escapee poll is running (only while a capped session is open). */
  readonly polling: () => boolean;
  /** Runs one poll now. */
  readonly pollNow: () => void;
}

export interface WindowsJobManagerOptions {
  readonly native?: WindowsJobNative;
  readonly pollIntervalMs?: number;
  readonly onWarning?: (warning: WindowsJobWarning) => void;
  readonly onStop?: (details: WindowsJobStopDetails) => void;
}

interface Tracked {
  readonly handle: bigint;
  /** 0n while unknown: nothing is adopted as its child until it is read. */
  created: bigint;
  readonly job: "main" | "escape";
  /** The poll that first saw it exited; it is forgotten one poll later. */
  exitSeenAt?: number;
}

interface CappedSession {
  readonly rootPid: number;
  readonly mainJob: bigint;
  readonly limits: WindowsJobLimits;
  readonly escapeJobs: Array<bigint>;
  readonly known: Map<number, Tracked>;
  rootCreated?: bigint | undefined;
  readonly parent?: number | undefined;
  readonly parentImage?: string | undefined;
  ended: boolean;
}

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

const formatStarted = (created: bigint | undefined): string | undefined => {
  if (created === undefined || created <= 0n) return undefined;
  const ms = Number((created - FILETIME_EPOCH_DIFF_100NS) / 10_000n);
  if (!Number.isFinite(ms) || ms <= 0) return String(created);
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(created) : date.toISOString();
};

const bytesToMiB = (bytes: bigint): number => Math.round((Number(bytes) / (1024 * 1024)) * 10) / 10;

/** A Win32 error code, or the message of a call that threw. */
type Failure = number | string;

const failureDetails = (failure: Failure, codeKey = "win32Error") =>
  typeof failure === "number" ? { [codeKey]: failure } : { error: failure };

/**
 * One manager serves every session of a server: a capped session puts the agent in a job with
 * kill-on-close and memory limits, and a shared poll puts any descendant that started outside it
 * (a packaged WindowsApps `py`/`python` alias runs in a job of its own) in a nested job with the
 * same limits. Every pid is checked against the kernel before it is trusted.
 */
export function makeWindowsJobManager(options: WindowsJobManagerOptions = {}): WindowsJobManager {
  const native = options.native ?? windowsJobNative();
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const sessions = new Set<CappedSession>();
  const owner = new Map<number, CappedSession>();
  const lastWarning = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let tick = 0;

  const warn = (message: string, details: Record<string, unknown> = {}, key?: string) => {
    if (key !== undefined) {
      const now = Date.now();
      const last = lastWarning.get(key);
      if (last !== undefined && now - last < WARNING_INTERVAL_MS) return;
      lastWarning.set(key, now);
    }
    try {
      options.onWarning?.({ message, details });
    } catch {}
  };

  const closeQuietly = (handle: bigint) => {
    try {
      native.closeHandle(handle);
    } catch {}
  };

  const readParentMeta = (handle: bigint) => {
    if (options.onStop === undefined) return {};
    let parent: number | undefined;
    let parentImage: string | undefined;
    try {
      const parentPid = native.processIdentity(handle)?.parentPid;
      if (parentPid !== undefined && parentPid > 0) parent = parentPid;
    } catch {}
    if (parent !== undefined) {
      try {
        parentImage = native.processImage?.(parent);
      } catch {}
    }
    return { parent, parentImage };
  };

  const collectStopDetails = (
    rootPid: number,
    jobs: ReadonlyArray<bigint>,
    capped: boolean,
    meta: {
      readonly created?: bigint | undefined;
      readonly parent?: number | undefined;
      readonly parentImage?: string | undefined;
    },
  ): WindowsJobStopDetails | undefined => {
    if (options.onStop === undefined) return undefined;
    const pidSet = new Set<number>();
    let peakProcessBytes: bigint | undefined;
    let peakJobBytes: bigint | undefined;
    for (const job of jobs) {
      try {
        for (const p of native.jobPids?.(job) ?? []) pidSet.add(p);
      } catch {}
      try {
        const readback = native.queryLimits(job);
        if (readback === undefined) continue;
        if (peakProcessBytes === undefined || readback.peakProcessMemoryUsed > peakProcessBytes) {
          peakProcessBytes = readback.peakProcessMemoryUsed;
        }
        peakJobBytes = (peakJobBytes ?? 0n) + readback.peakJobMemoryUsed;
      } catch {}
    }
    const started = formatStarted(meta.created);
    return {
      pid: rootPid,
      ...(started !== undefined ? { started } : {}),
      ...(meta.parent !== undefined ? { parent: meta.parent } : {}),
      ...(meta.parentImage !== undefined ? { parentImage: meta.parentImage } : {}),
      pids: [...pidSet],
      ...(peakProcessBytes !== undefined ? { peakProcessMiB: bytesToMiB(peakProcessBytes) } : {}),
      ...(peakJobBytes !== undefined ? { peakJobMiB: bytesToMiB(peakJobBytes) } : {}),
      capped,
    };
  };

  const emitStop = (details: WindowsJobStopDetails | undefined) => {
    if (details === undefined) return;
    try {
      options.onStop?.(details);
    } catch {}
  };

  const limitsApplied = (job: bigint, limits: WindowsJobLimits) =>
    native.setLimits(
      job,
      JOB_LIMIT_FLAGS,
      BigInt(limits.processMemoryMiB) * MiB,
      BigInt(limits.jobMemoryMiB) * MiB,
    );

  /**
   * Whether a handle opened for snapshot row (pid, parentPid) really is that child of `parent`:
   * the kernel's own pid and parent pid must match, it must be running, not be older than the
   * parent, and not have started after the parent exited. Any of those failing means the pid was
   * reused between the snapshot and the open.
   */
  const verifiedCreation = (handle: bigint, pid: number, parentPid: number, parent: Tracked) => {
    if (parent.created === 0n) return undefined;
    const times = native.processTimes(handle);
    if (times === undefined || times.created === 0n || times.exited !== 0n) return undefined;
    const identity = native.processIdentity(handle);
    if (identity === undefined || identity.pid !== pid || identity.parentPid !== parentPid) {
      return undefined;
    }
    if (times.created < parent.created) return undefined;
    const parentTimes = native.processTimes(parent.handle);
    if (parentTimes === undefined) return undefined;
    if (parentTimes.exited !== 0n && times.created > parentTimes.exited) return undefined;
    return times.created;
  };

  /**
   * Stock containment: a job that ends the agent and what it started, without limits. Only
   * descendants created after the agent count, since a process whose parent died keeps that
   * parent's pid, which Windows reuses. `verify` adds the kernel identity checks the capped path
   * uses; it is set for an Antigravity agent whose limits Windows refused.
   */
  const holdStock = (
    pid: number,
    verify: boolean,
    killOnClose: boolean,
    adoptExisting = true,
  ): { readonly session?: WindowsJobSession; readonly failure?: Record<string, unknown> } => {
    const job = native.createJob();
    if (job === 0n) return { failure: { error: "CreateJobObjectW failed" } };
    if (killOnClose) {
      let killOnCloseFailure: Failure;
      try {
        killOnCloseFailure = native.setLimits(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0n, 0n);
      } catch (error) {
        killOnCloseFailure = describeError(error);
      }
      if (killOnCloseFailure !== 0) {
        warn(
          "Could not set kill-on-close on a stock Windows job; it will still terminate on stop",
          { pid, ...failureDetails(killOnCloseFailure) },
        );
      }
    }
    const root = joinStock(job, pid, verify, adoptExisting);
    if (root.failure !== 0) {
      closeQuietly(job);
      return { failure: failureDetails(root.failure, "assignError") };
    }
    const { rootCreated, parentMeta } = root;
    let ended = false;
    return {
      session: {
        capped: false,
        add: (added) => {
          if (ended) return false;
          const { failure } = joinStock(job, added, verify, adoptExisting);
          if (failure !== 0 && verify) {
            warn("Could not add a process to its agent's fallback job; it runs outside it", {
              pid: added,
              rootPid: pid,
              ...failureDetails(failure, "assignError"),
            });
          }
          return failure === 0;
        },
        end: () => {
          if (ended) return;
          ended = true;
          const stopDetails = collectStopDetails(pid, [job], false, {
            created: rootCreated,
            ...parentMeta,
          });
          try {
            native.terminateJob(job);
          } catch {}
          closeQuietly(job);
          emitStop(stopDetails);
        },
        release: () => {
          if (ended) return;
          ended = true;
          if (killOnClose) {
            try {
              native.setLimits(job, 0, 0n, 0n);
            } catch {}
          }
          closeQuietly(job);
        },
        pids: () => (ended ? [] : (native.jobPids?.(job) ?? [])),
        inspect: () => ({ mainJob: job, escapeJobs: [], tracked: [] }),
      },
    };
  };

  /** Assigns a process, then what it had already started; `failure` is 0 once it joined. */
  const joinStock = (job: bigint, pid: number, verify: boolean, adoptExisting: boolean) => {
    let target = 0n;
    let failure: Failure = -1;
    try {
      target = native.openProcess(pid);
      if (target !== 0n) failure = native.assign(job, target);
    } catch (error) {
      failure = describeError(error);
    }
    let rootCreated: bigint | undefined;
    let parentMeta: {
      readonly parent?: number | undefined;
      readonly parentImage?: string | undefined;
    } = {};
    if (failure !== 0) {
      if (target !== 0n) closeQuietly(target);
      return { failure, rootCreated, parentMeta };
    }
    try {
      if (adoptExisting) {
        parentMeta = readParentMeta(target);
        const created = native.processTimes(target)?.created;
        if (created !== undefined && created !== 0n) {
          rootCreated = created;
          holdStockDescendants(job, { handle: target, created, job: "main" }, pid, verify);
        } else if (verify) {
          missedStarted(pid, "could not read the agent's start time");
        }
      } else {
        parentMeta = { parent: process.pid, parentImage: process.execPath };
        const created = native.processTimes(target)?.created;
        if (created !== undefined && created !== 0n) rootCreated = created;
      }
    } catch (error) {
      if (verify) missedStarted(pid, describeError(error));
    } finally {
      closeQuietly(target);
    }
    return { failure, rootCreated, parentMeta };
  };

  /** The verified fallback could not look for what the agent had already started. */
  const missedStarted = (rootPid: number, error: string) =>
    warn(
      "Could not check what the agent had already started; those processes may run outside its fallback job",
      { rootPid, error },
    );

  const holdStockDescendants = (job: bigint, root: Tracked, rootPid: number, verify: boolean) => {
    const listed = native.processParents();
    if (listed === undefined && verify) missedStarted(rootPid, "could not read the process list");
    const parents = listed ?? new Map<number, number>();
    // With `verify`, the handles of held processes stay open until the pass ends, for parent checks.
    const held = new Map<number, Tracked>([[rootPid, root]]);
    const seen = new Set([rootPid]);
    try {
      let grew = true;
      while (grew) {
        grew = false;
        for (const [child, parentPid] of parents) {
          const parent = held.get(parentPid);
          if (seen.has(child) || parent === undefined) continue;
          seen.add(child);
          const handle = native.openProcess(child);
          if (handle === 0n) continue;
          let kept = false;
          let created: bigint | undefined;
          let failure: Failure = 0;
          try {
            created = verify
              ? verifiedCreation(handle, child, parentPid, parent)
              : native.processTimes(handle)?.created;
            if (created !== undefined && created >= root.created) {
              failure = native.assign(job, handle);
              if (failure === 0) {
                kept = verify;
                held.set(child, { handle: kept ? handle : 0n, created, job: "main" });
                grew = true;
              }
            }
          } catch (error) {
            // Stock behaviour for other agents is unchanged: a throw still ends the pass.
            if (!verify) throw error;
            failure = describeError(error);
          } finally {
            if (!kept) closeQuietly(handle);
          }
          // The agent's child by the snapshot (verified, unless checking it threw), left outside.
          if (verify && failure !== 0) {
            warn(
              "A process the agent had already started could not join its fallback job; it runs outside its fallback job",
              { pid: child, rootPid, ...failureDetails(failure, "assignError") },
            );
          }
        }
      }
    } finally {
      for (const [heldPid, tracked] of held) {
        if (heldPid !== rootPid && tracked.handle !== 0n) closeQuietly(tracked.handle);
      }
    }
  };

  const membershipUnknown = (session: CappedSession, pid: number) => {
    warn(
      "Could not check a process's job membership; it is not adopted until it can be checked",
      { pid, rootPid: session.rootPid },
      `membership:${session.rootPid}`,
    );
    return undefined;
  };

  /** Which of the session's jobs holds the process, joining one if it is in none of them. */
  const placeInJob = (session: CappedSession, handle: bigint, pid: number) => {
    const inMain = native.isProcessInJob(handle, session.mainJob);
    if (inMain === undefined) return membershipUnknown(session, pid);
    if (inMain) return "main" as const;
    for (const job of session.escapeJobs) {
      const inEscape = native.isProcessInJob(handle, job);
      if (inEscape === undefined) return membershipUnknown(session, pid);
      if (inEscape) return "escape" as const;
    }
    // Started before the agent joined its job: it joins that job too.
    if (native.assign(session.mainJob, handle) === 0) return "main" as const;
    // A packaged app runs in a job of its own; an empty job of ours nests inside it.
    const escape = native.createJob();
    if (escape === 0n) {
      warn(
        "Could not adopt a process that started outside its session's capped job",
        { pid, rootPid: session.rootPid },
        `adopt:${session.rootPid}`,
      );
      return undefined;
    }
    let failure: Failure;
    try {
      const limitsError = limitsApplied(escape, session.limits);
      failure = limitsError === 0 ? native.assign(escape, handle) : limitsError;
    } catch (error) {
      failure = describeError(error);
    }
    if (failure !== 0) {
      closeQuietly(escape);
      // A short-lived process that exited meanwhile needs no job.
      if (typeof failure === "number" && native.hasExited(handle)) return undefined;
      warn(
        "Could not adopt a process that started outside its session's capped job",
        { pid, rootPid: session.rootPid, ...failureDetails(failure) },
        `adopt:${session.rootPid}`,
      );
      return undefined;
    }
    session.escapeJobs.push(escape);
    return "escape" as const;
  };

  const discover = (session: CappedSession, parents: Map<number, number>) => {
    let grew = true;
    while (grew && !session.ended) {
      grew = false;
      for (const [pid, parentPid] of parents) {
        if (session.known.has(pid) || owner.has(pid)) continue;
        const parent = session.known.get(parentPid);
        if (parent === undefined) continue;
        const handle = native.openProcess(pid);
        if (handle === 0n) continue;
        let kept = false;
        try {
          const created = verifiedCreation(handle, pid, parentPid, parent);
          if (created === undefined) continue;
          const job = placeInJob(session, handle, pid);
          if (job === undefined) continue;
          session.known.set(pid, { handle, created, job });
          owner.set(pid, session);
          kept = true;
          grew = true;
        } finally {
          if (!kept) closeQuietly(handle);
        }
      }
    }
  };

  const prune = (session: CappedSession) => {
    for (const [pid, tracked] of session.known) {
      if (!native.hasExited(tracked.handle)) continue;
      if (tracked.exitSeenAt === undefined) {
        // Kept one more poll, so children it started just before exiting are still found.
        tracked.exitSeenAt = tick;
        continue;
      }
      if (tracked.exitSeenAt === tick) continue;
      session.known.delete(pid);
      if (owner.get(pid) === session) owner.delete(pid);
      closeQuietly(tracked.handle);
    }
    // A job with no processes left can gain none: only its members' children join it.
    for (let index = session.escapeJobs.length - 1; index >= 0; index--) {
      if (native.activeProcesses(session.escapeJobs[index]!) !== 0) continue;
      closeQuietly(session.escapeJobs[index]!);
      session.escapeJobs.splice(index, 1);
    }
  };

  /** A tracked process's handle stays open, so a start time read later is still its own. */
  const readMissingStarts = (session: CappedSession) => {
    for (const [pid, tracked] of session.known) {
      if (tracked.created !== 0n) continue;
      const created = native.processTimes(tracked.handle)?.created;
      if (created === undefined || created === 0n) continue;
      tracked.created = created;
      if (pid === session.rootPid) session.rootCreated = created;
    }
  };

  const stopPolling = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };

  const poll = () => {
    if (sessions.size === 0) {
      stopPolling();
      return;
    }
    tick += 1;
    let parents: Map<number, number> | undefined;
    try {
      parents = native.processParents();
    } catch (error) {
      warn(
        "Could not read the process list to find escaped processes",
        { error: describeError(error) },
        "process-list",
      );
    }
    if (parents === undefined) {
      warn("Could not read the process list to find escaped processes", {}, "process-list");
    } else {
      for (const session of sessions) {
        try {
          readMissingStarts(session);
          discover(session, parents);
        } catch (error) {
          warn(
            "Escaped-process adoption failed; retrying next poll",
            { rootPid: session.rootPid, error: describeError(error) },
            `discover:${session.rootPid}`,
          );
        }
      }
    }
    for (const session of sessions) {
      try {
        prune(session);
      } catch (error) {
        warn(
          "Could not release exited processes; retrying next poll",
          { rootPid: session.rootPid, error: describeError(error) },
          `prune:${session.rootPid}`,
        );
      }
    }
  };

  const startPolling = () => {
    if (timer !== undefined) return;
    timer = setInterval(poll, pollIntervalMs);
    timer.unref?.();
  };

  const endCapped = (session: CappedSession) => {
    if (session.ended) return;
    session.ended = true;
    sessions.delete(session);
    for (const pid of session.known.keys()) if (owner.get(pid) === session) owner.delete(pid);
    if (sessions.size === 0) stopPolling();
    const jobs = [session.mainJob, ...session.escapeJobs];
    const stopDetails = collectStopDetails(session.rootPid, jobs, true, {
      created: session.known.get(session.rootPid)?.created || session.rootCreated,
      parent: session.parent,
      parentImage: session.parentImage,
    });
    // Each step stands alone: one throwing call must not leave other jobs or handles open.
    const failures: Array<string> = [];
    const step = (name: string, run: () => void) => {
      try {
        run();
      } catch (error) {
        failures.push(`${name}: ${describeError(error)}`);
      }
    };
    for (const job of jobs) step("terminate", () => native.terminateJob(job));
    for (const job of jobs) step("close job", () => native.closeHandle(job));
    for (const tracked of session.known.values())
      step("close process", () => native.closeHandle(tracked.handle));
    session.escapeJobs.length = 0;
    session.known.clear();
    for (const key of lastWarning.keys()) {
      if (key.endsWith(`:${session.rootPid}`)) lastWarning.delete(key);
    }
    emitStop(stopDetails);
    if (failures.length > 0) {
      warn("Ending a capped session's jobs partly failed", {
        rootPid: session.rootPid,
        error: failures.join("; "),
      });
    }
  };

  /** Tracks a process now in one of the session's jobs, then adopts what it had already started. */
  const track = (session: CappedSession, pid: number, handle: bigint, job: Tracked["job"]) => {
    let created: bigint | undefined;
    try {
      created = native.processTimes(handle)?.created;
    } catch {}
    if (pid === session.rootPid && created !== undefined && created !== 0n) {
      session.rootCreated = created;
    }
    session.known.set(pid, { handle, created: created ?? 0n, job });
    owner.set(pid, session);
    if (created === undefined || created === 0n) {
      // Without the agent's creation time no descendant can be told from a reused pid.
      warn(
        "Could not read an agent's start time; its descendants are not adopted until it can be read",
        { pid },
      );
      return;
    }
    try {
      const parents = native.processParents();
      if (parents === undefined)
        warn("Could not read the process list to find escaped processes", { pid }, "process-list");
      else discover(session, parents);
    } catch (error) {
      warn("Escaped-process adoption failed; retrying next poll", {
        pid,
        error: describeError(error),
      });
    }
  };

  const addCapped = (session: CappedSession, pid: number): boolean => {
    if (session.ended) return false;
    // A tracked process's open handle keeps Windows from reusing its pid, so this is the same one.
    const holder = owner.get(pid);
    if (holder !== undefined) return holder === session;
    let handle = 0n;
    let job: Tracked["job"] | undefined;
    let failure: Failure | undefined;
    try {
      handle = native.openProcess(pid);
      // `placeInJob` warns about its own failures.
      if (handle === 0n) failure = -1;
      else job = placeInJob(session, handle, pid);
    } catch (error) {
      failure = describeError(error);
    }
    if (failure !== undefined) {
      warn("Could not add a process to its agent's capped job; it runs outside it", {
        pid,
        rootPid: session.rootPid,
        ...failureDetails(failure),
      });
    }
    if (job === undefined) {
      if (handle !== 0n) closeQuietly(handle);
      return false;
    }
    track(session, pid, handle, job);
    return true;
  };

  const holdCapped = (pid: number, limits: WindowsJobLimits): WindowsJobSession | undefined => {
    const job = native.createJob();
    if (job === 0n) {
      warn("Could not create a Windows job for an agent; it runs without one", { pid });
      return undefined;
    }
    let limitsFailure: Failure;
    try {
      limitsFailure = limitsApplied(job, limits);
    } catch (error) {
      limitsFailure = describeError(error);
    }
    if (limitsFailure !== 0) {
      closeQuietly(job);
      const fallback = holdStock(pid, true, true);
      if (fallback.session !== undefined) {
        warn(
          "Windows refused the job memory limits; this agent runs uncapped in a kill-on-stop job",
          {
            pid,
            ...failureDetails(limitsFailure),
          },
        );
      } else {
        warn(
          "Windows refused the job memory limits and the agent could not join a fallback job; it runs without one",
          { pid, ...failureDetails(limitsFailure), ...fallback.failure },
        );
      }
      return fallback.session;
    }
    let root = 0n;
    let assignFailure: Failure = -1;
    try {
      root = native.openProcess(pid);
      if (root !== 0n) assignFailure = native.assign(job, root);
    } catch (error) {
      assignFailure = describeError(error);
    }
    if (assignFailure !== 0) {
      if (root !== 0n) closeQuietly(root);
      closeQuietly(job);
      warn("Could not put an agent in its capped Windows job; it runs without one", {
        pid,
        ...failureDetails(assignFailure),
      });
      return undefined;
    }
    const parentMeta = readParentMeta(root);
    const session: CappedSession = {
      rootPid: pid,
      mainJob: job,
      limits,
      escapeJobs: [],
      known: new Map(),
      parent: parentMeta.parent,
      parentImage: parentMeta.parentImage,
      ended: false,
    };
    sessions.add(session);
    // The poll also reads a start time that was unknown here.
    startPolling();
    track(session, pid, root, "main");
    return {
      capped: true,
      add: (added) => addCapped(session, added),
      end: () => endCapped(session),
      pids: () =>
        session.ended
          ? []
          : [
              ...new Set(
                [session.mainJob, ...session.escapeJobs].flatMap(
                  (handle) => native.jobPids?.(handle) ?? [],
                ),
              ),
            ],
      inspect: () => ({
        mainJob: session.mainJob,
        escapeJobs: [...session.escapeJobs],
        tracked: [...session.known].map(([trackedPid, tracked]) => ({
          pid: trackedPid,
          created: tracked.created,
          job: tracked.job,
        })),
      }),
    };
  };

  return {
    hold: (pid, holdOptions = {}) => {
      try {
        return holdOptions.limits === undefined
          ? holdStock(
              pid,
              false,
              holdOptions.killOnClose !== false,
              holdOptions.adoptExisting !== false,
            ).session
          : holdCapped(pid, holdOptions.limits);
      } catch (error) {
        warn(
          "Could not put a process in a Windows job; it runs without one",
          { pid, error: describeError(error) },
          "hold-failure",
        );
        return undefined;
      }
    },
    polling: () => timer !== undefined,
    pollNow: poll,
  };
}

export interface WindowsKillJob {
  readonly add: (pid: number) => boolean;
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

let killJobs: WindowsJobManager | undefined;

/**
 * An uncapped job that ends one process and what it starts, on its own. A process already in an
 * agent's capped job keeps those limits: this job nests inside that one, so hold it there first.
 */
export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  killJobs ??= makeWindowsJobManager();
  const session = killJobs.hold(pid);
  return session === undefined
    ? undefined
    : { add: session.add, stop: session.end, pids: session.pids };
}
