import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -ano` lists every connection, not just listeners; ~80 bytes per row, sized for ~200k rows. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const IPHLPAPI = "t3-tcp-iphlpapi";
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_INSUFFICIENT_BUFFER = 122;
const MIB_TCPROW_OWNER_PID_BYTES = 24;
const MIB_TCP6ROW_OWNER_PID_BYTES = 56;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsTcpListener {
  /** The bound address: dotted IPv4, or compressed lowercase IPv6 without brackets or a zone. */
  readonly address: string;
  readonly port: number;
  readonly pid: number | null;
}

/** Lazily loads `ffi-rs` and opens iphlpapi.dll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsTcpListeners/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: IPHLPAPI, path: "iphlpapi.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const LOCAL_ADDRESSES: ReadonlySet<string> = new Set(["0.0.0.0", "127.0.0.1", "::", "::1"]);

/** One spelling per IP address, so `[0:0::1]` and `::1%4` both read `::1`; null when invalid. */
export const normalizeIpAddress = (text: string): string | null => {
  if (NodeNet.isIPv4(text)) return text;
  const address = text.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  return NodeNet.isIPv6(address) ? new URL(`http://[${address}]`).hostname.slice(1, -1) : null;
};

export const formatIpv6Address = (bytes: Buffer): string =>
  normalizeIpAddress(bytes.toString("hex").replace(/(.{4})(?=.)/g, "$1:"))!;

const readNativeWindowsTcpListeners = (
  loaded: typeof import("ffi-rs"),
): ReadonlyArray<WindowsTcpListener> | null => {
  try {
    const { DataType, load } = loaded;
    const sizeBuf = Buffer.alloc(4);
    const queryTable = (addressFamily: number): Buffer | null => {
      let buf = Buffer.allocUnsafe(4096);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        sizeBuf.writeUInt32LE(buf.length, 0);
        const status = load({
          library: IPHLPAPI,
          funcName: "GetExtendedTcpTable",
          retType: DataType.U32,
          paramsType: [
            DataType.U8Array,
            DataType.U8Array,
            DataType.I32,
            DataType.U32,
            DataType.U32,
            DataType.U32,
          ],
          paramsValue: [buf, sizeBuf, 0, addressFamily, TCP_TABLE_OWNER_PID_LISTENER, 0],
        }) as number;
        if (status === 0) return buf;
        if (status !== ERROR_INSUFFICIENT_BUFFER) return null;
        const needed = sizeBuf.readUInt32LE(0);
        if (needed <= 0 || needed > NETSTAT_MAX_OUTPUT_BYTES) return null;
        buf = Buffer.allocUnsafe(needed);
      }
      return null;
    };

    const listeners: Array<WindowsTcpListener> = [];
    const v4 = queryTable(AF_INET);
    if (v4 === null || v4.length < 4) return null;
    const v4Count = v4.readUInt32LE(0);
    if (4 + v4Count * MIB_TCPROW_OWNER_PID_BYTES > v4.length) return null;
    for (let i = 0; i < v4Count; i += 1) {
      const offset = 4 + i * MIB_TCPROW_OWNER_PID_BYTES;
      const port = v4.readUInt16BE(offset + 8);
      if (port <= 0 || port >= 65536) continue;
      const pid = v4.readUInt32LE(offset + 20);
      const address = v4.subarray(offset + 4, offset + 8).join(".");
      listeners.push({ address, port, pid: pid > 0 ? pid : null });
    }

    const v6 = queryTable(AF_INET6);
    if (v6 === null || v6.length < 4) return null;
    const v6Count = v6.readUInt32LE(0);
    if (4 + v6Count * MIB_TCP6ROW_OWNER_PID_BYTES > v6.length) return null;
    for (let i = 0; i < v6Count; i += 1) {
      const offset = 4 + i * MIB_TCP6ROW_OWNER_PID_BYTES;
      const port = v6.readUInt16BE(offset + 20);
      if (port <= 0 || port >= 65536) continue;
      const pid = v6.readUInt32LE(offset + 52);
      const address = formatIpv6Address(v6.subarray(offset, offset + 16));
      listeners.push({ address, port, pid: pid > 0 ? pid : null });
    }
    return listeners;
  } catch {
    return null;
  }
};

/** Null for a listening row whose endpoint cannot be read; undefined for every other row. */
const parseWindowsTcpListenerLine = (line: string): WindowsTcpListener | null | undefined => {
  // Foreign port `:0` identifies a listening TCP socket regardless of Windows locale.
  const fields = line.trim().split(/\s+/);
  if (fields.length < 4 || fields[0]?.toUpperCase() !== "TCP") return undefined;
  const localEndpoint = fields[1] ?? "";
  const foreignEndpoint = fields[2] ?? "";
  if (!foreignEndpoint.endsWith(":0")) return undefined;
  const lastColon = localEndpoint.lastIndexOf(":");
  const address = normalizeIpAddress(localEndpoint.slice(0, Math.max(lastColon, 0)));
  if (address === null) return null;
  const port = Number(localEndpoint.slice(lastColon + 1));
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  const pid = Number(fields.at(-1));
  return { address, port, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
};

const exitedWithError = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code !== null && result.code !== 0;

/** Listening rows on every address, null for one netstat printed but this could not read. */
const readTcpListenerRows = Effect.fn("windowsTcpListeners.readRows")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
): Effect.fn.Return<
  ReadonlyArray<WindowsTcpListener | null> | null,
  ProcessRunner.ProcessRunError
> {
  if ((yield* HostProcess.Platform) === "win32") {
    const binding = yield* NativeBinding;
    if (binding !== null) {
      const native = yield* Effect.sync(() => readNativeWindowsTcpListeners(binding));
      if (native !== null) return native;
    }
  }
  const runNetstat = (protocol: "tcp" | "tcpv6") =>
    processRunner.run({
      command: netstatCommand,
      args: ["-ano", "-p", protocol],
      timeout: NETSTAT_TIMEOUT,
      maxOutputBytes: NETSTAT_MAX_OUTPUT_BYTES,
    });
  const [tcp4, tcp6] = yield* Effect.all([runNetstat("tcp"), runNetstat("tcpv6")], {
    concurrency: 2,
  });
  // One failed query leaves a partial snapshot that could hide another process sharing a
  // port across IPv4/IPv6.
  if (exitedWithError(tcp4) || exitedWithError(tcp6)) return null;
  return `${tcp4.stdout}\n${tcp6.stdout}`
    .split(/\r?\n/g)
    .map(parseWindowsTcpListenerLine)
    .filter((row) => row !== undefined);
});

/** Loopback and wildcard listeners. Resolves to `null` when native FFI and netstat both fail. */
export const queryWindowsTcpListeners = Effect.fn("windowsTcpListeners.query")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
) {
  const rows = yield* readTcpListenerRows(processRunner, netstatCommand);
  if (rows === null) return null;
  return rows.filter((row) => row !== null).filter(({ address }) => LOCAL_ADDRESSES.has(address));
});

/**
 * Listeners on every address. Resolves to `null` when any of them could not be read, so a caller
 * never mistakes a partial list for all of them.
 */
export const queryAllWindowsTcpListeners = Effect.fn("windowsTcpListeners.queryAll")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
) {
  const rows = yield* readTcpListenerRows(processRunner, netstatCommand);
  const listeners = rows?.filter((row) => row !== null);
  return listeners === undefined || listeners.length !== rows?.length ? null : listeners;
});
