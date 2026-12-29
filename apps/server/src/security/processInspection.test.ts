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
import type { ProcessEnvironmentNames } from "../process/windowsProcessEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProcessInspection from "./processInspection.ts";

const host = (
  platform: NodeJS.Platform,
  options: {
    readonly files?: Record<string, string>;
    readonly fds?: Record<string, string>;
    readonly run?: (input: ProcessRunner.ProcessRunInput) => string | null;
  } = {},
) => {
  const read = (method: string, value: string | undefined) =>
    value === undefined
      ? Effect.fail(
          PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method }),
        )
      : Effect.succeed(value);
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, platform),
    FileSystem.layerNoop({
      readFileString: (path) => read("readFileString", options.files?.[path]),
      readDirectory: () => Effect.succeed(Object.keys(options.fds ?? {})),
      readLink: (path) => read("readLink", options.fds?.[path.split("/").at(-1)!]),
    }),
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) => {
        const stdout = options.run?.(input) ?? null;
        return Effect.succeed({
          stdout: stdout ?? "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(stdout === null ? 1 : 0),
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

it("accepts only loopback IP addresses", () => {
  const loopback = ["127.0.0.1", "127.9.8.7", "::1", "[::1]", "0:0:0:0:0:0:0:1"];
  const mapped = ["::ffff:127.0.0.1", "[::ffff:7f01:203]"];
  const reachable = ["0.0.0.0", "::", "[::]", "*", "192.168.1.5", "::ffff:0.0.0.0", "fe80::1"];
  const malformed = ["", "localhost", "127.1", "127.0.0.1.evil.com", "::ffff:7f0:1", "[]", "::1]"];
  expect([...loopback, ...mapped].filter((a) => !ProcessInspection.isLoopbackAddress(a))).toEqual(
    [],
  );
  expect([...reachable, ...malformed].filter(ProcessInspection.isLoopbackAddress)).toEqual([]);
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
  const row = (address: string, inode: number, state = "0A") =>
    `   0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1\n`;
  const header = "  sl  local_address rem_address   st tx_queue rx_queue\n";
  const fds = { "0": "/dev/null", "3": "socket:[1]", "4": "socket:[2]", "5": "socket:[3]" };
  const tcp = header + row("0501A8C0:0050", 1) + row("00000000:0051", 2) + row("0100007F:1", 99);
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

  it.effect("reads every macOS address and refuses a failed or unparseable lsof", () =>
    Effect.gen(function* () {
      const query = (stdout: string | null) =>
        ProcessInspection.queryPidTcpListeners(7).pipe(
          Effect.provide(host("darwin", { run: () => stdout })),
        );
      const names = ["*:80", "[::]:81", "192.168.1.5:82", "[::1]:83"];
      const found = yield* query(`p7\ncnode\n${names.map((name) => `f1\nn${name}\n`).join("")}`);
      expect(found.map(({ address }) => address)).toEqual(["*", "::", "192.168.1.5", "::1"]);
      for (const output of [null, "p7\nf1\nnsomewhere\n", "p7\nf1\n", "p8\nf1\nn[::1]:83\n"]) {
        expect(yield* reasonOf(query(output))).toBe("listeners-unreadable");
      }
    }),
  );
});

describe("scanProcessTreeForbiddenEnv", () => {
  const clean: ProcessEnvironmentNames = { status: "ok", names: new Set(["PATH"]) };
  const token: ProcessEnvironmentNames = { status: "ok", names: new Set(["Github_Token"]) };
  const unreadable: ProcessEnvironmentNames = { status: "unreadable", reason: "denied" };
  /** Each process list is served once, then the last one repeats. */
  const scan = (
    tables: ReadonlyArray<Record<number, number>>,
    first: Record<number, ProcessEnvironmentNames>,
    later = first,
  ) => {
    let reads = 0;
    const reader: ProcessInspection.ProcessTreeReader = {
      readParents: Effect.sync(() => {
        const table = tables[Math.min(reads++, tables.length - 1)]!;
        return new Map(Object.entries(table).map(([pid, parent]) => [Number(pid), parent]));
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

  const scanMac = (options: { readonly kernel?: string; readonly ps?: [string, string] }) =>
    reasonOf(ProcessInspection.scanProcessTreeForbiddenEnv({ rootPid: 7 })).pipe(
      Effect.provide(
        host("darwin", {
          run: ({ command, args }) =>
            command === "/bin/sh"
              ? "50\n    7     1 S\n   50     7 R+\n   51     7 Z\n"
              : `    7 ${options.ps?.[args.includes("-E") ? 1 : 0]}\n`,
        }),
      ),
      Effect.provideService(
        MacProcessEnvironment.NativeBinding,
        options.kernel === undefined
          ? null
          : {
              DataType: FfiRs.DataType,
              load: (({ paramsValue: [, , output, size] }: { paramsValue: Array<Buffer> }) => {
                size!.writeBigUInt64LE(BigInt(Buffer.from(options.kernel!).copy(output!)));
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
      expect(yield* scanMac({ kernel: `${filled}GH_TOKEN=x\0A=1\0B=2\0C=3\0` })).toBe(
        "forbidden-variable",
      );
      expect(yield* scanMac({ kernel: `${start}node\0app.js\0MODE=dev\0` })).toBe(
        "environment-unreadable",
      );
      expect(yield* scanMac({ ps: ["node app.js", "node app.js PATH=/bin"] })).toBe("passed");
      expect(yield* scanMac({ ps: ["node app.js", "node app.js A=1 GH_TOKEN=x"] })).toBe(
        "forbidden-variable",
      );
      expect(yield* scanMac({ ps: ["node A=1", "node A=1"] })).toBe("environment-unreadable");
    }),
  );
});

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
    }).pipe(Effect.scoped, Effect.provide(host("win32"))),
);
