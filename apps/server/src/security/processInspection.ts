import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";

const COMMAND_TIMEOUT = Duration.seconds(5);
const PROC_TCP_LISTEN = "0A";
/** SYN_RECV, FIN_WAIT2, TIME_WAIT and NEW_SYN_RECV, which the kernel can print without a full socket. */
const PROC_TCP_SHORT_STATES: ReadonlySet<string> = new Set(["03", "05", "06", "0C"]);
const DEFAULT_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "SSH_AUTH_SOCK",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

const REASONS = {
  "unsupported-platform": "cannot be inspected on this platform",
  "listeners-unreadable": "has TCP listeners that could not all be read",
  "no-listeners": "has no TCP listener",
  "port-missing": "is not listening on the expected port",
  "non-loopback": "is listening on an address other computers can reach",
  "table-unreadable": "could not be placed in a complete process list",
  "root-exited": "is no longer running",
  "environment-unreadable": "has an environment that could not be read",
  "forbidden-variable": "has a forbidden environment variable",
  "tree-changing": "kept starting processes during the check",
  "image-unreadable": "has a program file, arguments or start time that could not be read",
} as const;

export class ProcessInspectionError extends Schema.TaggedError<ProcessInspectionError>()(
  "ProcessInspectionError",
  {
    reason: Schema.Literals(Object.keys(REASONS) as Array<keyof typeof REASONS>),
    pid: Schema.Number,
    variable: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Process ${this.pid} ${REASONS[this.reason]}.`;
  }
}

export type HostRead<A> = Effect.Effect<
  A,
  PlatformError.PlatformError | ProcessRunner.ProcessRunError,
  FileSystem.FileSystem | ProcessRunner.ProcessRunner
>;

export interface TcpListener {
  /** An IP address as `normalizeIpAddress` spells it, or `*` where `lsof` reports a wildcard. */
  readonly address: string;
  readonly port: number;
}

/**
 * Runs the system's own programs. They take nothing from the caller, whose PATH and folder can lead
 * into an untrusted repository, so each command must be a full path.
 */
const systemRunner = Effect.gen(function* () {
  const { run } = yield* ProcessRunner.ProcessRunner;
  const hostEnv = yield* HostProcess.Environment;
  const system32 = windowsSystem32Path(hostEnv, "");
  const confined = (yield* HostProcess.isWindows)
    ? { cwd: system32, env: { SystemRoot: hostEnv.SystemRoot, PATH: system32 } }
    : // One spelling of names and times, whatever the user's language or a clock change.
      { cwd: "/", env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC0" } };
  return ProcessRunner.ProcessRunner.of({
    run: Effect.fn("processInspection.runSystemProgram")((input) =>
      run({ timeout: COMMAND_TIMEOUT, ...input, ...confined, extendEnv: false }),
    ),
  });
});

const readWindowsListeners = Effect.fnUntraced(function* (pid: number) {
  const listeners = yield* WindowsTcpListeners.queryAllWindowsTcpListeners(
    yield* systemRunner,
    windowsSystem32Path(yield* HostProcess.Environment, "netstat.exe"),
  );
  // A listener without an owner could be this process's.
  if (listeners === null || listeners.some((listener) => listener.pid === null)) return null;
  return listeners.filter((listener) => listener.pid === pid);
});

/** Each 32-bit word of the hex address is little-endian. */
const decodeProcAddress = (hex: string): string => {
  const bytes = Buffer.from(hex, "hex").swap32();
  return bytes.length === 4 ? bytes.join(".") : WindowsTcpListeners.formatIpv6Address(bytes);
};

/**
 * A whole row as the kernel prints it, capturing the local address and port, state, inode, and the
 * numbers only a full socket has. Every column is matched, since losing one shifts the rest.
 */
const procTcpRow = (addressDigits: number) => {
  const address = `[0-9A-F]{${addressDigits}}`;
  const count = "(?:0|[1-9]\\d*)";
  const columns = [
    "\\d+:",
    `(${address}):([0-9A-F]{4})`,
    `${address}:[0-9A-F]{4}`,
    "(0[1-9A-D])",
    "[0-9A-F]{8}:[0-9A-F]{8}", // tx_queue:rx_queue
    "[0-9A-F]{2}:[0-9A-F]{8,}", // tr:tm->when
    "[0-9A-F]{8}", // retrnsmt
    count, // uid
    count, // timeout
    `(${count})`, // inode
    count, // references
    "[0-9a-f]{8}(?:[0-9a-f]{8})?", // kernel address
  ];
  // Retransmit timeout, ack timeout, ack state, congestion window and slow start threshold.
  const socket = `((?:\\s+${count}){4}\\s+(?:-1|${count}))?`;
  return new RegExp(`^\\s*${columns.join("\\s+")}${socket}\\s*$`);
};

const PROC_TCP_TABLES = [
  { path: "/proc/net/tcp", row: procTcpRow(8) },
  { path: "/proc/net/tcp6", row: procTcpRow(32) },
];

const readLinuxListeners = Effect.fnUntraced(function* (pid: number) {
  const fileSystem = yield* FileSystem.FileSystem;
  const links = yield* Effect.forEach(
    yield* fileSystem.readDirectory(`/proc/${pid}/fd`),
    (fd) =>
      fileSystem.readLink(`/proc/${pid}/fd/${fd}`).pipe(
        // The process closed it after the folder was listed.
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      ),
    { concurrency: 16 },
  );
  const inodes = new Set(links.flatMap((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []));
  const listeners: Array<TcpListener> = [];
  for (const { path, row } of PROC_TCP_TABLES) {
    const [header = "", ...lines] = (yield* fileSystem.readFileString(path)).split("\n");
    // Every row ends its line, so text after the last line break is a row that was cut off.
    if (!/^\s*sl\s+local_address\s/.test(header) || lines.pop() !== "") return null;
    for (const line of lines) {
      const [, address, hexPort, state, inode, socket] = row.exec(line) ?? [];
      if (address === undefined || hexPort === undefined) return null;
      if (state === undefined || inode === undefined) return null;
      if (socket === undefined && !PROC_TCP_SHORT_STATES.has(state)) return null;
      if (state !== PROC_TCP_LISTEN || !inodes.has(inode)) continue;
      const port = Number.parseInt(hexPort, 16);
      if (port === 0) return null;
      listeners.push({ address: decodeProcAddress(address), port });
    }
  }
  return listeners;
});

const readMacListeners = Effect.fnUntraced(function* (pid: number) {
  const { run } = yield* systemRunner;
  const result = yield* run({
    command: "/usr/sbin/lsof",
    args: ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", String(pid), "-F", "pcn"],
  });
  // lsof also exits 1 when the process has no listener, which no caller accepts either.
  if (result.code !== 0) return null;
  const listeners: Array<TcpListener> = [];
  let files = 0;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("p") && line !== `p${pid}`) return null;
    if (line.startsWith("f")) files += 1;
    if (line === "" || /^[pcf]/.test(line)) continue;
    const [, host = "", portText] = /^n(.+):([1-9]\d{0,4})(?: \(LISTEN\))?$/.exec(line) ?? [];
    const address = host === "*" ? host : WindowsTcpListeners.normalizeIpAddress(host);
    if (address === null || portText === undefined || Number(portText) > 65535) return null;
    listeners.push({ address, port: Number(portText) });
  }
  return files > listeners.length ? null : listeners;
});

const LISTENER_READERS: Partial<
  Record<NodeJS.Platform, (pid: number) => HostRead<ReadonlyArray<TcpListener> | null>>
> = { win32: readWindowsListeners, linux: readLinuxListeners, darwin: readMacListeners };

/** Every TCP listener `pid` owns, on any address. Fails when that list might be incomplete. */
export const queryPidTcpListeners = Effect.fn("processInspection.queryPidTcpListeners")(function* (
  pid: number,
) {
  const read = LISTENER_READERS[yield* HostProcess.Platform];
  if (read === undefined) {
    return yield* new ProcessInspectionError({ reason: "unsupported-platform", pid });
  }
  const listeners = yield* read(pid).pipe(
    Effect.mapError(
      (cause) => new ProcessInspectionError({ reason: "listeners-unreadable", pid, cause }),
    ),
  );
  if (listeners === null) {
    return yield* new ProcessInspectionError({ reason: "listeners-unreadable", pid });
  }
  return listeners.map(({ address, port }): TcpListener => ({ address, port }));
});

/** True only for `127.0.0.0/8`, `::1` and IPv4-mapped `127.0.0.0/8`; never for a host name. */
export const isLoopbackAddress = (address: string): boolean => {
  const normalized = WindowsTcpListeners.normalizeIpAddress(address);
  // Two groups must follow `ffff`: `::ffff:7f00:1:2` is an ordinary, routable address.
  return (
    normalized !== null && /^(?:127\.|::1$|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$)/.test(normalized)
  );
};

/** `listeners` is every listener `pid` owns, or null when that could not be read. */
export const verifyLoopbackOnlyListeners = Effect.fn(
  "processInspection.verifyLoopbackOnlyListeners",
)(function* (input: {
  readonly pid: number;
  readonly expectedPort: number;
  readonly listeners: ReadonlyArray<TcpListener> | null;
}) {
  const { pid, expectedPort, listeners } = input;
  const reason =
    listeners === null
      ? "listeners-unreadable"
      : listeners.length === 0
        ? "no-listeners"
        : !listeners.every(({ address }) => isLoopbackAddress(address))
          ? "non-loopback"
          : !listeners.some(({ port }) => port === expectedPort)
            ? "port-missing"
            : null;
  if (reason !== null) return yield* new ProcessInspectionError({ reason, pid });
});

interface ProcessEntry {
  readonly parentPid: number;
  /** When the process started, which tells it from a later one with its pid; null if unreadable. */
  readonly identity: string | null;
}

export interface ProcessTreeReader {
  /** Every running process; null when the list might be incomplete. */
  readonly readParents: HostRead<ReadonlyMap<number, ProcessEntry> | null>;
  /** A pid left out of the result counts as unreadable. */
  readonly readNames: (
    pids: ReadonlyArray<number>,
  ) => HostRead<ReadonlyMap<number, WindowsProcessEnvironment.ProcessEnvironmentNames>>;
}

const variableNames = (entries: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(entries.flatMap((entry) => /^([^=]+)=/s.exec(entry)?.[1] ?? []));

const environmentNames = (
  names: ReadonlySet<string>,
  complete: boolean,
): WindowsProcessEnvironment.ProcessEnvironmentNames =>
  complete && names.size > 0
    ? { status: "ok", names }
    : { status: "unreadable", reason: "the environment was empty or overwritten" };

const windowsTreeReader: ProcessTreeReader = {
  readParents: Effect.gen(function* () {
    const table = yield* WindowsProcessTable.readWindowsProcessTableNative();
    if (table === null) return null;
    const startTimes = yield* WindowsProcessEnvironment.readWindowsProcessStartTimes(
      table.map(({ pid }) => pid),
    );
    return new Map(
      table.flatMap(({ pid, ppid }) => {
        const identity = startTimes.get(pid);
        // A process with no entry exited after the table was read.
        return identity === undefined ? [] : [[pid, { parentPid: ppid, identity }] as const];
      }),
    );
  }),
  readNames: WindowsProcessEnvironment.readWindowsProcessEnvironmentNames,
};

const linuxTreeReader: ProcessTreeReader = {
  readParents: Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pids = (yield* fileSystem.readDirectory("/proc")).filter((name) => /^\d+$/.test(name));
    const rows = yield* Effect.forEach(
      pids,
      Effect.fnUntraced(function* (pid) {
        const stat = yield* fileSystem
          .readFileString(`/proc/${pid}/stat`)
          .pipe(
            Effect.catch((error) =>
              Effect.flatMap(fileSystem.exists(`/proc/${pid}`), (exists) =>
                exists ? Effect.fail(error) : Effect.succeed(null),
              ),
            ),
          );
        if (stat === null) return [];
        // The command field can hold spaces and parentheses, so read from after its end.
        const fields = stat
          .slice(stat.lastIndexOf(")") + 1)
          .trim()
          .split(" ");
        const [state, parentPid, threads] = [fields[0], Number(fields[1]), Number(fields[17])];
        const identity = fields[19] ?? "";
        if (!Number.isInteger(parentPid) || !Number.isInteger(threads) || !/^\d+$/.test(identity)) {
          return [null];
        }
        // A main thread that exited before the others also reads as a zombie.
        return state === "Z" && threads <= 1
          ? []
          : [[Number(pid), { parentPid, identity }] as const];
      }),
      { concurrency: 16 },
    );
    const entries = rows.flat().filter((row) => row !== null);
    return entries.length < rows.flat().length ? null : new Map(entries);
  }),
  readNames: Effect.fnUntraced(function* (pids) {
    const fileSystem = yield* FileSystem.FileSystem;
    const rows = yield* Effect.forEach(
      pids,
      (pid) =>
        fileSystem.readFileString(`/proc/${pid}/environ`).pipe(
          Effect.map((raw) => {
            const entries = raw.split("\0").filter((entry) => entry !== "");
            // A program that sets its own title can write over its environment.
            const complete = raw.endsWith("\0") && entries.every((entry) => entry.includes("="));
            return [pid, environmentNames(variableNames(entries), complete)] as const;
          }),
          Effect.orElseSucceed(() => [pid, environmentNames(new Set(), false)] as const),
        ),
      { concurrency: 16 },
    );
    return new Map(rows);
  }),
};

const macNames = ({ argumentCount, text }: MacProcessEnvironment.MacProcessArguments) => {
  const entries = text.split("\0").slice(1);
  const firstArgument = entries.findIndex((entry) => entry !== "");
  const tail = firstArgument < 0 ? [] : entries.slice(firstArgument + argumentCount);
  const start = tail.findIndex((entry) => entry !== "");
  const length = start < 0 ? -1 : tail.slice(start).indexOf("");
  // An empty entry ends the environment; the kernel's own `name=value` strings come after it.
  const environment = length < 0 ? [] : tail.slice(start, start + length);
  // Blank arguments, and the padding `process.title` leaves behind, hide where the environment
  // starts, so this block could be the kernel's. `PATH` rules that out: no kernel string has it.
  const complete =
    argumentCount > 0 &&
    environment.every((entry) => entry.includes("=")) &&
    variableNames(environment).has("PATH");
  // A long title can also push variables into the skipped entries, so every entry is searched.
  return environmentNames(variableNames(entries), complete);
};

const macTreeReader: ProcessTreeReader = {
  readParents: Effect.gen(function* () {
    const { run } = yield* systemRunner;
    const result = yield* run({
      command: "/bin/sh",
      // `ps` lists itself, and would look like a new process each time this runs inside the tree.
      args: ["-c", "echo $$; exec /bin/ps -A -o pid=,ppid=,stat=,lstart="],
    });
    const [psPid, ...lines] = result.stdout.trim().split("\n");
    const rows = lines.map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\d{4})\s*$/.exec(line));
    if (result.code !== 0 || rows.includes(null)) return null;
    return new Map(
      rows.flatMap((row) =>
        row === null || row[1] === psPid || row[3]!.startsWith("Z")
          ? []
          : [[Number(row[1]), { parentPid: Number(row[2]), identity: row[4]! }] as const],
      ),
    );
  }),
  // `ps -E` is no substitute: it prints arguments and environment as one line, with no boundary.
  readNames: (pids) =>
    MacProcessEnvironment.readMacProcessArguments(pids).pipe(
      Effect.map((native) => new Map([...native].map(([pid, found]) => [pid, macNames(found)]))),
    ),
};

const NATIVE_READERS: Partial<Record<NodeJS.Platform, ProcessTreeReader>> = {
  win32: windowsTreeReader,
  linux: linuxTreeReader,
  darwin: macTreeReader,
};

/** The program name of every process on this host; null when the list might be incomplete. */
export const readProcessNames: HostRead<ReadonlyArray<string> | null> = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    const table = yield* WindowsProcessTable.readWindowsProcessTableNative();
    return table?.map(({ name }) => name) ?? null;
  }
  if (platform === "darwin") {
    const { run } = yield* systemRunner;
    const result = yield* run({ command: "/bin/ps", args: ["-A", "-o", "comm="] });
    // A path here, which can hold spaces.
    const names = result.stdout.split("\n").flatMap((line) => line.trim().split("/").at(-1) || []);
    return result.code !== 0 || names.length === 0 ? null : names;
  }
  if (platform !== "linux") return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const pids = (yield* fileSystem.readDirectory("/proc")).filter((name) => /^\d+$/.test(name));
  // Without the first process, /proc is mounted to hide other users' processes.
  if (!pids.includes("1")) return null;
  const names = yield* Effect.forEach(
    pids,
    (pid) =>
      fileSystem.readFileString(`/proc/${pid}/comm`).pipe(
        Effect.map((name) => [name.trim()]),
        // It exited after the folder was listed.
        Effect.catch((error) =>
          Effect.flatMap(fileSystem.exists(`/proc/${pid}`), (exists) =>
            exists ? Effect.fail(error) : Effect.succeed([]),
          ),
        ),
      ),
    { concurrency: 16 },
  );
  return names.flat();
});

interface ProcessImage {
  readonly executablePath: string;
  /** The first arguments after the program's own name, as far as they could be told apart. */
  readonly args: ReadonlyArray<string>;
  /** The Linux AppImage it says it was started from. */
  readonly appImagePath?: string | undefined;
}

/**
 * Stops at the first argument whose quotes the plain rule cannot read. No Windows path holds a
 * quote, so a server's program and entry always come before that point.
 */
const leadingWindowsArguments = (commandLine: string): ReadonlyArray<string> => {
  const token = /\s*(?:"([^"]*)"|([^\s"]+))(?=\s|$)/y;
  const found: Array<string> = [];
  for (let match = token.exec(commandLine); match !== null; match = token.exec(commandLine)) {
    found.push(match[1] ?? match[2]!);
  }
  return found;
};

/** `startedAt` turns the start time in the platform's process list into milliseconds since 1970. */
const IMAGE_READERS: Partial<
  Record<
    NodeJS.Platform,
    {
      readonly read: (pid: number) => HostRead<ProcessImage | null>;
      readonly startedAt: (identity: string) => HostRead<number>;
    }
  >
> = {
  win32: {
    read: (pid) =>
      Effect.map(WindowsProcessEnvironment.readWindowsProcessImage(pid), (image) =>
        image === null
          ? null
          : {
              executablePath: image.executablePath,
              args: leadingWindowsArguments(image.commandLine).slice(1),
            },
      ),
    // 100 ns ticks since 1601.
    startedAt: (identity) =>
      Effect.succeed(Number(BigInt(identity) / 10_000n) - 11_644_473_600_000),
  },
  linux: {
    read: Effect.fnUntraced(function* (pid) {
      const fileSystem = yield* FileSystem.FileSystem;
      const executablePath = yield* fileSystem.readLink(`/proc/${pid}/exe`);
      const commandLine = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`);
      const environment = yield* fileSystem.readFileString(`/proc/${pid}/environ`);
      const appImage = environment.split("\0").find((entry) => entry.startsWith("APPIMAGE="));
      return {
        executablePath,
        args: commandLine.split("\0").slice(1, -1),
        appImagePath: appImage?.slice("APPIMAGE=".length) || undefined,
      };
    }),
    // Ticks since boot; every architecture Node runs on reports 100 a second. The boot time is
    // rounded down, so a program file written just before the start can only be refused.
    startedAt: Effect.fnUntraced(function* (identity) {
      const stat = yield* (yield* FileSystem.FileSystem).readFileString("/proc/stat");
      return Number(/^btime (\d+)$/m.exec(stat)?.[1]) * 1000 + Number(identity) * 10;
    }),
  },
  darwin: {
    read: Effect.fnUntraced(function* (pid) {
      const native = yield* MacProcessEnvironment.readMacProcessArguments([pid]);
      const found = native.get(pid);
      if (found === undefined) return null;
      const [program = "", ...entries] = found.text.split("\0");
      const first = entries.findIndex((entry) => entry !== "");
      if (first < 0) return null;
      // The kernel keeps the path as it was given, link included.
      const executablePath = yield* (yield* FileSystem.FileSystem).realPath(program);
      return { executablePath, args: entries.slice(first + 1, first + found.argumentCount) };
    }),
    startedAt: (identity) => Effect.succeed(Date.parse(`${identity} UTC`)),
  },
};

/** What `pid` runs and since when, from the operating system instead of the process's own records. */
export const readProcessImage = Effect.fn("processInspection.readProcessImage")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const [reader, tree] = [IMAGE_READERS[platform], NATIVE_READERS[platform]];
  if (reader === undefined || tree === undefined) {
    return yield* new ProcessInspectionError({ reason: "unsupported-platform", pid });
  }
  const unreadable = (cause?: unknown) =>
    new ProcessInspectionError({ reason: "image-unreadable", pid, cause });
  const identityOf = Effect.map(tree.readParents, (table) => table?.get(pid)?.identity ?? null);
  return yield* Effect.gen(function* () {
    const identity = yield* identityOf;
    const image = yield* reader.read(pid);
    // Read again: the pid could have passed to another process in between.
    if (identity === null || image === null || identity !== (yield* identityOf)) return null;
    const createTimeMs = yield* reader.startedAt(identity);
    return image.executablePath === "" || !Number.isFinite(createTimeMs)
      ? null
      : { ...image, createTimeMs };
  }).pipe(
    Effect.mapError(unreadable),
    Effect.filterOrFail(
      (image) => image !== null,
      () => unreadable(),
    ),
  );
});

const processTree = (table: ReadonlyMap<number, ProcessEntry>, rootPid: number) => {
  const tree = new Set([rootPid]);
  // A set visits members added while it is being iterated.
  for (const pid of tree) {
    for (const [child, { parentPid }] of table) if (parentPid === pid) tree.add(child);
  }
  return [...tree];
};

/**
 * Fails unless `rootPid` and every live descendant was read and none has a forbidden variable.
 * A process counts as read only if the lists from before and after the read show the same start
 * time for its pid; otherwise the pid changed hands and the next pass reads its new process.
 */
export const scanProcessTreeForbiddenEnv = Effect.fn(
  "processInspection.scanProcessTreeForbiddenEnv",
)(function* (input: {
  readonly rootPid: number;
  readonly forbiddenKeys?: ReadonlySet<string>;
  readonly maxPasses?: number;
  readonly reader?: ProcessTreeReader;
}) {
  const { rootPid, forbiddenKeys = DEFAULT_FORBIDDEN_KEYS, maxPasses = 3 } = input;
  const reader = input.reader ?? NATIVE_READERS[yield* HostProcess.Platform];
  if (reader === undefined) {
    return yield* new ProcessInspectionError({ reason: "unsupported-platform", pid: rootPid });
  }
  const forbidden = new Set([...forbiddenKeys].map((key) => key.toUpperCase()));
  const readTable = Effect.gen(function* () {
    const table = yield* reader.readParents.pipe(
      Effect.mapError(
        (cause) => new ProcessInspectionError({ reason: "table-unreadable", pid: rootPid, cause }),
      ),
    );
    if (table?.has(rootPid)) return table;
    const reason = table === null ? "table-unreadable" : "root-exited";
    return yield* new ProcessInspectionError({ reason, pid: rootPid });
  });

  let table = yield* readTable;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const tree = processTree(table, rootPid);
    const environments = yield* reader
      .readNames(tree)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProcessInspectionError({ reason: "environment-unreadable", pid: rootPid, cause }),
        ),
      );
    const scanned = new Map<number, string>();
    for (const pid of tree) {
      const found = environments.get(pid);
      if (found?.status !== "ok") continue;
      const variable = [...found.names].find((name) => forbidden.has(name.toUpperCase()));
      if (variable !== undefined) {
        return yield* new ProcessInspectionError({ reason: "forbidden-variable", pid, variable });
      }
      const identity = table.get(pid)?.identity ?? null;
      if (identity !== null) scanned.set(pid, identity);
    }
    const before = table;
    table = yield* readTable;
    const isSameProcess = (pid: number) => before.get(pid)?.identity === table.get(pid)?.identity;
    if (!isSameProcess(rootPid)) {
      return yield* new ProcessInspectionError({ reason: "root-exited", pid: rootPid });
    }
    const unread = tree.find((pid) => !scanned.has(pid) && table.has(pid) && isSameProcess(pid));
    if (unread !== undefined) {
      return yield* new ProcessInspectionError({
        reason: "environment-unreadable",
        pid: unread,
        cause: environments.get(unread),
      });
    }
    const current = processTree(table, rootPid);
    if (current.every((pid) => scanned.has(pid) && isSameProcess(pid))) {
      return { processCount: current.length };
    }
  }
  return yield* new ProcessInspectionError({ reason: "tree-changing", pid: rootPid });
});
