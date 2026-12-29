// oxlint-disable effecttsgo/node-builtin-import -- real child processes and sockets check the native Windows readers.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FfiRs from "ffi-rs";

import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import type { ProcessEnvironmentNames } from "../process/windowsProcessEnvironment.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProcessInspection from "./processInspection.ts";

const host = (
  platform: NodeJS.Platform,
  options: {
    readonly files?: Record<string, string | (() => string)>;
    readonly fds?: Record<string, string>;
    /** Standard output, with the exit code when it is not 0. */
    readonly run?: (input: ProcessRunner.ProcessRunInput) => string | readonly [string, number];
  } = {},
) => {
  const read = (method: string, value: string | (() => string) | undefined) =>
    value === undefined
      ? Effect.fail(
          PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method }),
        )
      : Effect.sync(() => (typeof value === "string" ? value : value()));
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, platform),
    FileSystem.layerNoop({
      readFileString: (path) => read("readFileString", options.files?.[path]),
      readDirectory: () => Effect.succeed(Object.keys(options.fds ?? {})),
      readLink: (path) => read("readLink", options.fds?.[path.split("/").at(-1)!]),
    }),
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) => {
        const output = options.run?.(input) ?? "";
        const [stdout, code] = typeof output === "string" ? [output, 0] : output;
        return Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    }),
  );
};

const reasonOf = <A, R>(effect: Effect.Effect<A, ProcessInspection.ProcessInspectionError, R>) =>
  effect.pipe(
    Effect.as("passed" as const),
    Effect.catchTags({ ProcessInspectionError: ({ reason }) => Effect.succeed(reason) }),
  );

it("accepts only loopback IP addresses (strict framing)", () => {
  const loopback = ["127.0.0.1", "127.9.8.7", "::1", "[::1]", "[::1%4]", "0:0:0:0:0:0:0:1"];
  const mapped = ["::ffff:127.0.0.1", "::ffff:7f00:1", "[::ffff:7f01:203]"];
  const reachable = ["0.0.0.0", "::", "[::]", "*", "192.168.1.5", "::ffff:0.0.0.0", "fe80::1"];
  // An ordinary address that only starts like the mapped form: 0:0:0:0:ffff:7f00:1:2.
  const lookalike = "::ffff:7f00:1:2";
  const malformed = ["", "localhost", "127.1", "127.0.0.1.evil.com", "::ffff:7f0:1", "[]", "::1]"];
  const badZones = ["[::1%]", "::1%", "[::1%12%34]"];
  expect([...loopback, ...mapped].filter((a) => !ProcessInspection.isLoopbackAddress(a))).toEqual(
    [],
  );
  expect(
    [...reachable, lookalike, ...malformed, ...badZones].filter(
      ProcessInspection.isLoopbackAddress,
    ),
  ).toEqual([]);
});

it.effect("requires a readable, loopback-only listener list that has the expected port", () =>
  Effect.gen(function* () {
    const verify = (listeners: ReadonlyArray<ProcessInspection.TcpListener> | null) =>
      reasonOf(
        ProcessInspection.verifyLoopbackOnlyListeners({ pid: 7, expectedPort: 80, listeners }),
      );
    const local = { address: "127.0.0.1", port: 80 };
    expect(yield* verify([local, { address: "::1", port: 81 }])).toBe("passed");
    expect(yield* verify(null)).toBe("listeners-unreadable");
    expect(yield* verify([])).toBe("no-listeners");
    expect(yield* verify([{ ...local, port: 81 }])).toBe("port-missing");
    expect(yield* verify([local, { address: "192.168.1.5", port: 81 }])).toBe("non-loopback");
  }),
);

describe("queryPidTcpListeners", () => {
  const socket = " 100 0 0 10 0";
  const row = (address: string, inode: number | string, state = "0A", trailing = socket) =>
    `   0: ${address} ${address.replace(/[^:]/g, "0")} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 ffff8cb0bc798000${trailing}\n`;
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  const fds = { "0": "/dev/null", "3": "socket:[1]", "4": "socket:[2]", "5": "socket:[3]" };
  const tcp = header + row("0501A8C0:0050", 1) + row("00000000:0051", 2) + row("0100007F:0001", 99);
  const tcp6 =
    header +
    row(`${"0".repeat(32)}:0052`, 3) +
    row("0000000000000000FFFF00000100007F:0053", 3) +
    row(`${"0".repeat(24)}01000000:0054`, 3, "01");

  it.effect("reads every Linux address and refuses an unreadable table", () =>
    Effect.gen(function* () {
      const files = { "/proc/net/tcp": tcp, "/proc/net/tcp6": tcp6 };
      const query = ProcessInspection.queryPidTcpListeners(7);
      expect(yield* query.pipe(Effect.provide(host("linux", { files, fds })))).toEqual([
        { address: "192.168.1.5", port: 80 },
        { address: "0.0.0.0", port: 81 },
        { address: "::", port: 82 },
        { address: "::ffff:7f00:1", port: 83 },
      ]);
      const partial = host("linux", { files: { "/proc/net/tcp": tcp }, fds });
      expect(yield* reasonOf(query).pipe(Effect.provide(partial))).toBe("listeners-unreadable");
      expect(yield* reasonOf(query).pipe(Effect.provide(host("freebsd")))).toBe(
        "unsupported-platform",
      );
    }),
  );

  it.effect("refuses Linux and macOS rows it cannot read in full (strict framing)", () =>
    Effect.gen(function* () {
      const local = row("0100007F:0050", 1);
      const queryLinux = (extra: string) =>
        reasonOf(ProcessInspection.queryPidTcpListeners(7)).pipe(
          Effect.provide(
            host("linux", {
              files: { "/proc/net/tcp": header + local + extra, "/proc/net/tcp6": header },
              fds,
            }),
          ),
        );
      const lan = "0501A8C0:0051";
      const whole = {
        "another process's listener": row(lan, 99),
        established: row(lan, 99, "01", " 27 4 31 10 -1"),
        "closing, full": row(lan, 99, "05"),
        // The kernel prints these without the five numbers only a full socket has.
        "closing, timewait": `   2: ${lan} 05B2A8C0:01BB 05 00000000:00000000 03:000009F4 00000000     0        0 0 3 ffff8cb0ec394a00\n`,
        timewait: row(lan, 0, "06", ""),
        handshake: row(lan, 0, "03", "          "),
        "new handshake": row(lan, 0, "0C", ""),
      };
      for (const [name, extra] of Object.entries(whole)) {
        expect(yield* queryLinux(extra), name).toBe("passed");
      }
      const malformed = {
        inode: row(lan, "?"),
        state: row(lan, 2, "??"),
        "lowercase state": row(lan, 2, "0a"),
        "short address": row("01A8C0:0051", 2),
        "address of the other family": row(`${"0".repeat(32)}:0051`, 2),
        port: row("0501A8C0:51", 2),
        "remote address": row(lan, 2).replace("00000000:0000", "????????:0000"),
        slot: row(lan, 2).replace("0:", "?:"),
        "cut inside the inode": row(lan, 25).replace(/5 1 ffff.*\n/, ""),
        "listener without socket numbers": row(lan, 99, "0A", ""),
        "connection without socket numbers": row(lan, 99, "01", ""),
        "timewait with some socket numbers": row(lan, 0, "06", " 100 0 0 10"),
        "extra column": row(lan, 99, "0A", `${socket} 0`),
        "kernel address": row(lan, 99).replace("ffff8cb0bc798000", "ffff8cb0bc79"),
        ...Object.fromEntries(
          row(lan, 99)
            .trim()
            .split(/\s+/)
            .map((_, index, columns) => [
              `without column ${index} (${columns[index]})`,
              `${columns.toSpliced(index, 1).join(" ")}\n`,
            ]),
        ),
      };
      for (const [name, extra] of Object.entries(malformed)) {
        expect.soft(yield* queryLinux(extra), name).toBe("listeners-unreadable");
      }
      for (const line of [
        "n127.0.0.1:0",
        "n127.0.0.1:65536",
        "n127.0.0.1:080",
        "?192.168.1.5:81",
      ]) {
        const run = () =>
          `p7\ncnode\nf1\nn127.0.0.1:80\n${line.startsWith("n") ? "f2\n" : ""}${line}\n`;
        const reason = yield* reasonOf(ProcessInspection.queryPidTcpListeners(7)).pipe(
          Effect.provide(host("darwin", { run })),
        );
        expect.soft(reason, line).toBe("listeners-unreadable");
      }
    }),
  );

  it.effect("reads every macOS address and refuses a failed or unparseable lsof", () =>
    Effect.gen(function* () {
      const query = (stdout: string | readonly [string, number]) =>
        ProcessInspection.queryPidTcpListeners(7).pipe(
          Effect.provide(host("darwin", { run: () => stdout })),
        );
      const names = ["*:80", "[::]:81", "192.168.1.5:82", "[::1]:83"];
      const found = yield* query(`p7\ncnode\n${names.map((name) => `f1\nn${name}\n`).join("")}`);
      expect(found.map(({ address }) => address)).toEqual(["*", "::", "192.168.1.5", "::1"]);
      for (const output of [
        ["", 1] as const,
        "p7\nf1\nnsomewhere\n",
        "p7\nf1\n",
        "p8\nf1\nn[::1]:83\n",
      ]) {
        expect(yield* reasonOf(query(output))).toBe("listeners-unreadable");
      }
    }),
  );
});

it.effect("refuses netstat rows it cannot read in full (strict framing)", () =>
  Effect.gen(function* () {
    const query = (lan: string) =>
      ProcessInspection.queryPidTcpListeners(7).pipe(
        Effect.provide(
          host("win32", {
            run: ({ args }) =>
              args.includes("tcpv6")
                ? ""
                : `  Proto  Local Address  Foreign Address  State  PID\r\n  TCP  127.0.0.1:80  0.0.0.0:0  LISTENING  7\r\n${lan}`,
          }),
        ),
        Effect.provideService(WindowsTcpListeners.NativeBinding, null),
      );
    expect(yield* query("  TCP  192.168.1.5:81  1.1.1.1:443  ESTABLISHED  7\r\n")).toEqual([
      { address: "127.0.0.1", port: 80 },
    ]);
    const malformed = [
      "TCP  192.168.1.5:81  ???  LISTENING  7",
      "TCP  192.168.1.5:81  0.0.0.0:  LISTENING  7",
      "TCP  192.168.1.5:81  0.0.0.0:00  LISTENING  7",
      "TCP  192.168.1.5:81  0.0.0.0:0  LISTENING",
      "TCP  192.168.1.5:81  0.0.0.0:0  LISTENING  4294967296",
      "TCP  192.168.1.5:81  0.0.0.0:0  LISTENING  9007199254740993",
      "TCP  192.168.1.5:81",
      "TCP  ???:81  1.1.1.1:443  ESTABLISHED  7",
      "TCP  192.168.1.5:81  [::%]:443  LISTENING  7",
      "TCP  [::1%]:81  [::]:0  LISTENING  7",
      "TCP  [::1%12%34]:81  [::]:0  LISTENING  7",
    ];
    for (const row of malformed) {
      expect.soft(yield* reasonOf(query(`  ${row}\r\n`)), row).toBe("listeners-unreadable");
    }
  }),
);

describe("scanProcessTreeForbiddenEnv", () => {
  const clean: ProcessEnvironmentNames = { status: "ok", names: new Set(["PATH"]) };
  const token: ProcessEnvironmentNames = { status: "ok", names: new Set(["Github_Token"]) };
  const unreadable: ProcessEnvironmentNames = { status: "unreadable", reason: "denied" };
  /** Each process list is served once, then the last one repeats. */
  const scan = (
    tables: ReadonlyArray<Record<number, number | readonly [number, string | null]>>,
    first: Record<number, ProcessEnvironmentNames>,
    later = first,
  ) => {
    let reads = 0;
    const reader: ProcessInspection.ProcessTreeReader = {
      readParents: Effect.sync(() => {
        const table = tables[Math.min(reads++, tables.length - 1)]!;
        return new Map(
          Object.entries(table).map(([pid, entry]) => {
            const [parentPid, identity] = typeof entry === "number" ? [entry, "100"] : entry;
            return [Number(pid), { parentPid, identity }];
          }),
        );
      }),
      readNames: (pids) =>
        Effect.sync(() => {
          const names = reads === 1 ? first : later;
          return new Map(pids.flatMap((pid) => (names[pid] ? [[pid, names[pid]] as const] : [])));
        }),
    };
    return reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 1, reader })).pipe(
      Effect.provide(host("linux")),
    );
  };

  it.effect("passes only a settled tree in which every live process was read", () =>
    Effect.gen(function* () {
      const tree = { 1: 0, 2: 1, 3: 2, 9: 0 };
      const all = { 1: clean, 2: clean, 3: clean, 4: clean, 5: clean };
      expect(yield* scan([tree], all)).toBe("passed");
      expect(yield* scan([tree], { ...all, 1: token })).toBe("forbidden-variable");
      expect(yield* scan([tree], { ...all, 3: token })).toBe("forbidden-variable");
      expect(yield* scan([tree], { ...all, 3: unreadable })).toBe("environment-unreadable");
      expect(yield* scan([tree], { 1: clean, 2: clean })).toBe("environment-unreadable");
      expect(yield* scan([tree], { ...all, 1: unreadable })).toBe("environment-unreadable");
      expect(yield* scan([tree, { 1: 0, 2: 1 }], { ...all, 3: unreadable })).toBe("passed");
      expect(yield* scan([tree, { 2: 1 }], all)).toBe("root-exited");
      expect(yield* scan([tree, { ...tree, 1: [0, "200"] }], all)).toBe("root-exited");
      expect(yield* scan([{ ...tree, 3: [2, null] }], all)).toBe("environment-unreadable");
      const restarts = ["1", "2", "3", "4"].map((start) => ({ 1: 0, 2: [1, start] as const }));
      expect(yield* scan(restarts, all)).toBe("tree-changing");
      const churn = [{ 1: 0 }, { 1: 0, 2: 1 }, { 1: 0, 3: 1 }, { 1: 0, 4: 1 }];
      expect(yield* scan(churn, all)).toBe("tree-changing");
      expect(yield* scan(churn.slice(0, 3), all)).toBe("passed");
      // Pid 2 was clean, exited, and came back as another process.
      const grown = [
        { 1: 0, 2: 1 },
        { 1: 0, 2: 1, 3: 1 },
      ];
      expect(yield* scan(grown, all, { ...all, 2: token })).toBe("forbidden-variable");
    }),
  );

  it.effect("inspects the process that takes over a scanned pid (fail closed)", () =>
    Effect.gen(function* () {
      const stat = (parent: number, start: number) =>
        `0 (node) S ${parent} ${"0 ".repeat(15)}1 0 ${start} 0\n`;
      let snapshots = 0;
      const files = {
        "/proc/1/stat": stat(0, 100),
        // The tree keeps the same pids; only the start time shows that pid 2 was replaced.
        "/proc/2/stat": () => stat(1, ++snapshots === 1 ? 200 : 300),
        "/proc/1/environ": "PATH=/bin\0",
        "/proc/2/environ": () => (snapshots === 1 ? "PATH=/bin\0" : "GH_TOKEN=x\0"),
      };
      const scanLinux = reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 1 }));
      const linux = host("linux", { files, fds: { "1": "", "2": "" } });
      expect(yield* scanLinux.pipe(Effect.provide(linux))).toBe("forbidden-variable");
    }),
  );

  /** Serves `block` as the environment of any process, from addresses that name what they hold. */
  const pebBinding = (block: Buffer) => {
    const [peb, parameters, environment] = [0x1000n, 0x2000n, 0x3000n];
    const memory = new Map<bigint, Buffer>([
      [peb + 0x20n, Buffer.alloc(8)],
      [parameters, Buffer.alloc(0x3f8)],
    ]);
    memory.get(peb + 0x20n)!.writeBigUInt64LE(parameters);
    memory.get(parameters)!.writeBigUInt64LE(environment, 0x80);
    memory.get(parameters)!.writeBigUInt64LE(BigInt(block.length), 0x3f0);
    memory.set(environment, block);
    const load = ({ funcName, paramsValue: values }: { funcName: string; paramsValue: any[] }) => {
      if (funcName === "OpenProcess") return { value: 1n, errnoCode: 0 };
      if (funcName === "NtQueryInformationProcess") values[2].writeBigUInt64LE(peb, 8);
      if (funcName === "ReadProcessMemory") {
        values[4].writeBigUInt64LE(BigInt(memory.get(values[1])!.copy(values[2])));
        return 1;
      }
      return 0;
    };
    return { ...FfiRs, load: load as unknown as typeof FfiRs.load };
  };

  it.effect("refuses a Windows environment block without its ending (strict framing)", () =>
    Effect.gen(function* () {
      const scanBlock = (block: Buffer) =>
        reasonOf(
          ProcessInspection.scanProcessTreeForbiddenEnv({
            rootPid: 1,
            reader: {
              readParents: Effect.succeed(new Map([[1, { parentPid: 0, identity: "100" }]])),
              readNames: WindowsProcessEnvironment.readWindowsProcessEnvironmentNames,
            },
          }),
        ).pipe(
          Effect.provide(host("win32")),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(WindowsProcessEnvironment.NativeBinding, pebBinding(block)),
        );
      const utf16 = (text: string) => Buffer.from(text, "utf16le");
      expect(yield* scanBlock(utf16("=C:=C:\\\0PATH=C:\\\0\0"))).toBe("passed");
      expect(yield* scanBlock(utf16("A=1\0gh_token=\0\0"))).toBe("forbidden-variable");
      const malformed = {
        "cut inside a name": utf16("A=1\0GITHUB_TO"),
        "name without a value": utf16("A=1\0GITHUB_TO\0\0"),
        "single terminator": utf16("A=1\0B=2\0"),
        "odd byte count": Buffer.concat([utf16("A=1\0B=2\0\0"), Buffer.alloc(1)]),
        empty: utf16("\0\0"),
      };
      for (const [name, block] of Object.entries(malformed)) {
        expect(yield* scanBlock(block), name).toBe("environment-unreadable");
      }
    }),
  );

  /** `kernel` is what the kernel returns for the process; null when it refuses. */
  const scanMac = (options: { readonly kernel?: string | null }) =>
    reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 7 })).pipe(
      Effect.provide(
        host("darwin", {
          run: ({ command, args }) => {
            const start = "Mon Dec 28 21:00:00 2026";
            // A usable answer from `ps`, which must never stand in for the kernel's.
            if (command === "ps") return `    7 node${args.includes("-E") ? " PATH=/bin" : ""}\n`;
            return `50\n    7     1 S    ${start}\n   50     7 R+   ${start}\n   51     7 Z    ${start}\n`;
          },
        }),
      ),
      Effect.provideService(
        MacProcessEnvironment.NativeBinding,
        options.kernel === undefined
          ? null
          : {
              DataType: FfiRs.DataType,
              load: (({ paramsValue: [, , output, size] }: { paramsValue: Array<Buffer> }) => {
                if (typeof options.kernel !== "string") return -1;
                size!.writeBigUInt64LE(BigInt(Buffer.from(options.kernel).copy(output!)));
                return 0;
              }) as unknown as typeof FfiRs.load,
            },
      ),
    );

  it.effect("reads a macOS environment behind a renamed process, and refuses an empty one", () =>
    Effect.gen(function* () {
      const start = "\x03\0\0\0/usr/local/bin/node\0\0";
      const padded = `${start}t3\0\0\0\0\0\0`;
      expect(yield* scanMac({ kernel: `${padded}PATH=/bin\0` })).toBe("passed");
      expect(yield* scanMac({ kernel: `${padded}GH_TOKEN=\0PATH=/bin\0` })).toBe(
        "forbidden-variable",
      );
      // The title filled the space of all three arguments.
      const filled = `${start}a title as long as the arguments\0`;
      expect(yield* scanMac({ kernel: `${filled}GH_TOKEN=x\0A=1\0PATH=/bin\0` })).toBe(
        "forbidden-variable",
      );
      expect(yield* scanMac({ kernel: `${start}node\0app.js\0MODE=dev\0` })).toBe(
        "environment-unreadable",
      );
    }),
  );

  it.effect("refuses a macOS process the kernel does not describe (strict framing)", () =>
    Effect.gen(function* () {
      expect.soft(yield* scanMac({ kernel: null }), "refused").toBe("environment-unreadable");
      expect.soft(yield* scanMac({}), "no native library").toBe("environment-unreadable");
    }),
  );

  it.effect("never takes macOS kernel strings for an environment (strict framing)", () =>
    Effect.gen(function* () {
      const start = "\x03\0\0\0/usr/local/bin/node\0\0";
      // The kernel's own strings follow the environment, and libc blanks some of their values.
      const apple = "\0pfz=0x1\0ptr_munge=\0\0\0main_stack=0x2\0executable_path=/bin/node\0";
      const filled = "a title as long as the arguments\0";
      const empty = ["node\0app.js\0--dev\0", "t3\0\0\0\0\0\0", filled];
      for (const argv of empty) {
        expect(yield* scanMac({ kernel: start + argv + apple }), JSON.stringify(argv)).toBe(
          "environment-unreadable",
        );
        const variables = "HOME=/\0LANG=C\0PATH=/bin\0";
        expect(
          yield* scanMac({ kernel: start + argv + variables + apple }),
          JSON.stringify(argv),
        ).toBe("passed");
        expect(
          yield* scanMac({ kernel: `${start}${argv}GH_TOKEN=x\0${variables}${apple}` }),
          JSON.stringify(argv),
        ).toBe("forbidden-variable");
      }
      const unproven = {
        "blank first argument": "\x01\0\0\0/bin/node\0\0\0\0pfz=0x1\0ptr_munge=0x2\0",
        "no arguments": "\0\0\0\0/bin/node\0\0PATH=/bin\0\0pfz=0x1\0",
        // Skipping three arguments skips `PATH` too, and an argument may be spelled the same way.
        "PATH among the arguments": `${start}${filled}PATH=/bin\0HOME=/\0LANG=C\0${apple}`,
        "no PATH": `${start}${empty[0]}MODE=dev\0${apple}`,
        "cut inside a value": `${start}${empty[0]}MODE=dev\0PATH=/b`,
      };
      for (const [name, kernel] of Object.entries(unproven)) {
        expect.soft(yield* scanMac({ kernel }), name).toBe("environment-unreadable");
      }
    }),
  );

  it.effect("refuses a Linux environment that was cut short (strict framing)", () =>
    Effect.gen(function* () {
      const scanLinux = (environ: string) =>
        reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 1 })).pipe(
          Effect.provide(
            host("linux", {
              files: {
                "/proc/1/stat": `1 (node) S 0 ${"0 ".repeat(15)}1 0 100 0\n`,
                "/proc/1/environ": environ,
              },
              fds: { "1": "" },
            }),
          ),
        );
      expect(yield* scanLinux("HOME=/\0PATH=/bin\0")).toBe("passed");
      expect.soft(yield* scanLinux("HOME=/\0PATH=/b"), "cut").toBe("environment-unreadable");
    }),
  );
});

it.effect("reads what a Linux process runs, from which AppImage and since when", () =>
  Effect.gen(function* () {
    const files = {
      "/proc/stat": "cpu 1 2\nbtime 1700000000\n",
      "/proc/7/stat": `7 (a) b) S 1 ${"0 ".repeat(15)}1 0 250 0\n`,
      "/proc/7/cmdline":
        "jeongu\0/tmp/.mount_b/resources/app.asar/apps/server/dist/bin.mjs\0serve\0",
      "/proc/7/environ": "MY_APPIMAGE=/wrong\0APPIMAGE=/home/ada/JeonGu.AppImage\0PATH=/bin\0",
    };
    const fds = { "7": "", exe: "/tmp/.mount_b/jeongu" };
    const read = ProcessInspection.readProcessImage(7);
    expect(yield* read.pipe(Effect.provide(host("linux", { files, fds })))).toEqual({
      executablePath: "/tmp/.mount_b/jeongu",
      args: ["/tmp/.mount_b/resources/app.asar/apps/server/dist/bin.mjs", "serve"],
      appImagePath: "/home/ada/JeonGu.AppImage",
      createTimeMs: 1_700_000_002_500,
    });
    const { "/proc/7/environ": _, ...unreadable } = files;
    expect(
      yield* reasonOf(read).pipe(Effect.provide(host("linux", { files: unreadable, fds }))),
    ).toBe("image-unreadable");
  }),
);

it.effect("names every process, or none when some could be hidden", () =>
  Effect.gen(function* () {
    const names = (layer: ReturnType<typeof host>) =>
      ProcessInspection.readProcessNames.pipe(Effect.provide(layer));
    const files = { "/proc/1/comm": "systemd\n", "/proc/7/comm": "tailscaled\n" };
    expect(yield* names(host("linux", { files, fds: { "1": "", "7": "", self: "" } }))).toEqual([
      "systemd",
      "tailscaled",
    ]);
    // `hidepid` leaves out what other users run.
    expect(yield* names(host("linux", { files, fds: { "7": "" } }))).toBe(null);

    const mac = "/sbin/launchd\n/Applications/Tail scale.app/PlugIns/IPNExtension\n";
    expect(yield* names(host("darwin", { run: () => mac }))).toEqual(["launchd", "IPNExtension"]);
    expect(yield* names(host("darwin", { run: () => ["", 1] }))).toBe(null);
    expect(yield* names(host("freebsd"))).toBe(null);
  }),
);

it.effect("starts system programs by full path, with nothing from the caller", () =>
  Effect.gen(function* () {
    const reads = Effect.gen(function* () {
      yield* Effect.ignore(ProcessInspection.queryPidTcpListeners(7));
      yield* Effect.ignore(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 7 }));
      yield* Effect.ignore(ProcessInspection.readProcessNames);
    });
    const started = Effect.fnUntraced(function* (platform: NodeJS.Platform) {
      const runs: Array<ProcessRunner.ProcessRunInput> = [];
      yield* reads.pipe(
        Effect.provide(
          host(platform, {
            run: (input) => {
              runs.push(input);
              return "";
            },
          }),
        ),
        Effect.provideService(WindowsTcpListeners.NativeBinding, null),
        Effect.provideService(HostProcess.Environment, {
          SystemRoot: "C:\\Windows",
          PATH: "/repo/bin",
          DYLD_INSERT_LIBRARIES: "/repo/evil.dylib",
        }),
      );
      return runs;
    });

    const mac = yield* started("darwin");
    expect(mac.map(({ command }) => command)).toEqual(["/usr/sbin/lsof", "/bin/sh", "/bin/ps"]);
    expect(mac[1]?.args.at(-1)).toContain("exec /bin/ps ");
    for (const { cwd, env, extendEnv } of mac) {
      expect([cwd, env?.PATH, extendEnv]).toEqual(["/", "/usr/bin:/bin", false]);
      expect(env).not.toHaveProperty("DYLD_INSERT_LIBRARIES");
    }
    const windows = yield* started("win32");
    expect(windows).toHaveLength(2);
    for (const { command, cwd, env, extendEnv } of windows) {
      expect(command).toBe("C:\\Windows\\System32\\netstat.exe");
      expect([cwd, env?.PATH]).toEqual(["C:\\Windows\\System32\\", "C:\\Windows\\System32\\"]);
      expect(extendEnv).toBe(false);
    }
  }),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "inspects real Windows sockets and processes",
  () =>
    Effect.gen(function* () {
      const listen = (address: string) =>
        Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const server = NodeNet.createServer();
            server.listen(0, address, () => resume(Effect.succeed(server)));
          }),
          (server) => Effect.sync(() => server.close()),
        );
      // The preview scanner's local-only query leaves 127.0.0.2 out, as it does a LAN address.
      const addresses = ["127.0.0.1", "127.0.0.2", "::1"];
      const servers = yield* Effect.forEach(addresses, listen);
      const found = yield* ProcessInspection.queryPidTcpListeners(process.pid);
      for (const [index, address] of addresses.entries()) {
        const { port } = servers[index]!.address() as NodeNet.AddressInfo;
        expect(found).toContainEqual({ address, port });
      }

      const spawnIdle = (env: NodeJS.ProcessEnv) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
              stdio: "ignore",
              env: { SystemRoot: HostProcess.Environment.defaultValue().SystemRoot, ...env },
            }),
          ),
          (child) => Effect.sync(() => child.kill()),
        );
      const scan = (rootPid: number) =>
        reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid }));
      expect(yield* scan((yield* spawnIdle({})).pid!)).toBe("passed");
      expect(yield* scan((yield* spawnIdle({ gh_token: "" })).pid!)).toBe("forbidden-variable");
      expect(yield* scan(999_999_999)).toBe("root-exited");
      const names = yield* ProcessInspection.readProcessNames;
      expect(names?.map((name) => name.toLowerCase())).toContain("node.exe");
    }).pipe(Effect.scoped, Effect.provide(host("win32"))),
);
