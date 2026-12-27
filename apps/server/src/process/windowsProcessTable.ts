import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-process-table-kernel32";
const NTDLL = "t3-process-table-ntdll";
const SYSTEM_BASIC_PROCESS_INFORMATION = 252;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
// STATUS_NOT_IMPLEMENTED and STATUS_INVALID_INFO_CLASS: this Windows build has no class 252.
const UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([0xc0000002, 0xc0000003]);
// SYSTEM_BASICPROCESS_INFORMATION on 64-bit Windows: NextEntryOffset at 0, UniqueProcessId at 8,
// InheritedFromUniqueProcessId at 16, ImageName (UNICODE_STRING) Length at 32, MaximumLength at
// 34 and Buffer at 40. The name itself follows the record.
const BASIC_PROCESS_SIZE = 48;
const INITIAL_LIST_BYTES = 64 * 1024;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const FALLBACK_WARNING_INTERVAL_MS = 60_000;
const TH32CS_SNAPPROCESS = 0x2;
const ERROR_NO_MORE_FILES = 18;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32,
// szExeFile (WCHAR[260]) at 44.
const PROCESS_ENTRY_SIZE = 568;
const EXE_FILE_OFFSET = 44;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsProcessTableEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

type Ffi = typeof import("ffi-rs");

let loadedFfi: Ffi | null | undefined;

/** Loads `ffi-rs` and opens kernel32 and ntdll on first use; returns null if unavailable. */
const loadFfi = (): Ffi | null => {
  if (loadedFfi === undefined) {
    try {
      const loaded = requireForFfi("ffi-rs") as Ffi;
      loaded.open({ library: KERNEL32, path: "kernel32.dll" });
      loaded.open({ library: NTDLL, path: "ntdll.dll" });
      loadedFfi = loaded;
    } catch {
      loadedFfi = null;
    }
  }
  return loadedFfi;
};

export const NativeBinding = Context.Reference<Ffi | null>(
  "t3/process/windowsProcessTable/NativeBinding",
  { defaultValue: loadFfi },
);

/**
 * Reads the records Windows wrote to the first `end` bytes of `list`, or returns null when any of
 * them does not fit the layout above. Every `next` moves forward, so the walk always ends.
 */
const parseBasicProcessList = (
  list: Buffer,
  end: number,
): ReadonlyArray<WindowsProcessTableEntry> | null => {
  if (end > list.length) return null;
  const processes: Array<WindowsProcessTableEntry> = [];
  // Names are stored inline, so each name pointer less its position is the list's own address.
  let listAddress: bigint | undefined;
  for (let offset = 0; ;) {
    const nameStart = offset + BASIC_PROCESS_SIZE;
    if (nameStart > end) return null;
    const next = list.readUInt32LE(offset);
    if (next !== 0 && (next < BASIC_PROCESS_SIZE || next % 8 !== 0)) return null;
    const entryEnd = next === 0 ? end : offset + next;
    const pid = list.readBigUInt64LE(offset + 8);
    const ppid = list.readBigUInt64LE(offset + 16);
    const nameBytes = list.readUInt16LE(offset + 32);
    const nameCapacity = list.readUInt16LE(offset + 34);
    if (
      entryEnd > end ||
      pid > 0xffff_ffffn ||
      ppid > 0xffff_ffffn ||
      nameBytes % 2 !== 0 ||
      nameBytes > nameCapacity ||
      nameStart + nameCapacity > entryEnd
    ) {
      return null;
    }
    if (nameBytes > 0) {
      const address = list.readBigUInt64LE(offset + 40) - BigInt(nameStart);
      listAddress ??= address;
      if (address !== listAddress) return null;
    }
    if (pid > 0n) {
      processes.push({
        pid: Number(pid),
        ppid: Number(ppid),
        name: list.toString("utf16le", nameStart, nameStart + nameBytes),
      });
    }
    if (next === 0) return processes.length === 0 ? null : processes;
    offset += next;
  }
};

const exeFileName = (entry: Buffer): string => {
  let end = EXE_FILE_OFFSET;
  while (end + 1 < PROCESS_ENTRY_SIZE && entry.readUInt16LE(end) !== 0) end += 2;
  return entry.toString("utf16le", EXE_FILE_OFFSET, end);
};

/**
 * Reads the process list through one reused buffer, or returns why it could not. Unlike a Toolhelp
 * snapshot, which costs hundreds of milliseconds of kernel time, this takes well under one.
 */
const makeBasicProcessListReader = ({ DataType, load }: Ffi) => {
  let list = Buffer.alloc(INITIAL_LIST_BYTES);
  const returned = Buffer.alloc(4);
  let unsupported: string | undefined;
  return (): ReadonlyArray<WindowsProcessTableEntry> | string => {
    if (unsupported !== undefined) return unsupported;
    try {
      for (;;) {
        returned.writeUInt32LE(0);
        const status = load({
          library: NTDLL,
          funcName: "NtQuerySystemInformation",
          retType: DataType.U32,
          paramsType: [DataType.U32, DataType.U8Array, DataType.U32, DataType.U8Array],
          paramsValue: [SYSTEM_BASIC_PROCESS_INFORMATION, list, list.length, returned],
        }) as number;
        const size = returned.readUInt32LE(0);
        if (status === 0) return parseBasicProcessList(list, size) ?? "invalid process list layout";
        if (status !== STATUS_INFO_LENGTH_MISMATCH) {
          const reason = `NTSTATUS 0x${status.toString(16)}`;
          if (UNSUPPORTED_STATUSES.has(status)) unsupported = reason;
          return reason;
        }
        // At least doubling reaches the cap within a few tries, whatever size Windows asks for.
        const wanted = Math.max(size, list.length * 2);
        if (wanted > MAX_LIST_BYTES) return "process list too large";
        list = Buffer.alloc(wanted);
      }
    } catch {
      return "native call failed";
    }
  };
};

// A Toolhelp snapshot lists every process with its parent without opening any of them, so a
// terminal child the server may not query is still seen, as it is through Win32_Process.
const readToolhelpProcessTable = ({
  DataType,
  load,
}: Ffi): ReadonlyArray<WindowsProcessTableEntry> | null => {
  try {
    const snapshot = load({
      library: KERNEL32,
      funcName: "CreateToolhelp32Snapshot",
      retType: DataType.BigInt,
      paramsType: [DataType.U32, DataType.U32],
      paramsValue: [TH32CS_SNAPPROCESS, 0],
    }) as bigint;
    if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return null;
    try {
      const processes: Array<WindowsProcessTableEntry> = [];
      const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
      for (let funcName = "Process32FirstW"; ; funcName = "Process32NextW") {
        entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
        const { value, errnoCode } = load({
          library: KERNEL32,
          funcName,
          retType: DataType.I32,
          paramsType: [DataType.BigInt, DataType.U8Array],
          paramsValue: [snapshot, entry],
          errno: true,
        }) as { value: number; errnoCode: number };
        // Only ERROR_NO_MORE_FILES ends the walk; any other failure would hide live processes.
        if (value === 0) {
          if (errnoCode !== ERROR_NO_MORE_FILES) return null;
          break;
        }
        const pid = entry.readUInt32LE(8);
        if (pid > 0) {
          processes.push({ pid, ppid: entry.readUInt32LE(32), name: exeFileName(entry) });
        }
      }
      return processes.length === 0 ? null : processes;
    } finally {
      load({
        library: KERNEL32,
        funcName: "CloseHandle",
        retType: DataType.I32,
        paramsType: [DataType.BigInt],
        paramsValue: [snapshot],
      });
    }
  } catch {
    return null;
  }
};

interface ProcessTableRead {
  /** Null when neither source could list the processes. */
  readonly processes: ReadonlyArray<WindowsProcessTableEntry> | null;
  /** Why the Toolhelp snapshot was used, if it was. */
  readonly fallbackReason?: string;
}

interface ProcessTableReader {
  readonly read: () => ProcessTableRead;
  lastWarnedAt?: number;
}

const readers = new WeakMap<Ffi, ProcessTableReader>();

const processTableReader = (native: Ffi): ProcessTableReader => {
  let reader = readers.get(native);
  if (reader === undefined) {
    const readBasicProcessList = makeBasicProcessListReader(native);
    reader = {
      read: () => {
        const listed = readBasicProcessList();
        return typeof listed === "string"
          ? { processes: readToolhelpProcessTable(native), fallbackReason: listed }
          : { processes: listed };
      },
    };
    readers.set(native, reader);
  }
  return reader;
};

export const PROCESS_LIST_FALLBACK_WARNING =
  "Could not use the fast Windows process list; reading a slower Toolhelp snapshot instead";

/**
 * Every running process's parent pid, for callers outside Effect; undefined when the list cannot
 * be read. `onFallback` runs on each read that needed the Toolhelp snapshot, so limit its rate.
 */
export const readWindowsProcessParents = (
  onFallback?: (reason: string) => void,
  native = loadFfi(),
): Map<number, number> | undefined => {
  if (native === null) return undefined;
  const { processes, fallbackReason } = processTableReader(native).read();
  if (fallbackReason !== undefined) onFallback?.(fallbackReason);
  return processes === null ? undefined : new Map(processes.map(({ pid, ppid }) => [pid, ppid]));
};

/**
 * Reads every Windows process (`pid`, `ppid`, image name) via synchronous FFI. Returns null
 * when FFI is unavailable or fails so callers can fall back to PowerShell.
 */
export const readWindowsProcessTableNative = Effect.fn("process.readWindowsProcessTableNative")(
  function* (): Effect.fn.Return<ReadonlyArray<WindowsProcessTableEntry> | null> {
    if ((yield* HostProcess.Platform) !== "win32") return null;
    // Handles cross the FFI boundary as 64-bit integers.
    const arch = yield* HostProcess.Architecture;
    if (arch !== "x64" && arch !== "arm64") return null;
    const native = yield* NativeBinding;
    if (native === null) return null;
    const reader = processTableReader(native);
    const { processes, fallbackReason } = yield* Effect.sync(reader.read);
    if (fallbackReason !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      if (
        reader.lastWarnedAt === undefined ||
        now - reader.lastWarnedAt >= FALLBACK_WARNING_INTERVAL_MS
      ) {
        reader.lastWarnedAt = now;
        yield* Effect.logWarning(PROCESS_LIST_FALLBACK_WARNING).pipe(
          Effect.annotateLogs({ reason: fallbackReason }),
        );
      }
    }
    return processes;
  },
);
