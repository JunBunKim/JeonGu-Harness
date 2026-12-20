// oxlint-disable effecttsgo/node-builtin-import -- realpath containment and bounded NDJSON room-log I/O.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { newProjectFolderName } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

import { isPathWithinRoot } from "./claudeSafetyFloor.mjs";

const fsP = NodeFS.promises;

export const ROOM_LOG_REL = ".jeongu/room-log.ndjson";
export const MAX_CONTEXT_ENTRIES = 20;
export const MAX_CONTEXT_BYTES = 16_384;
// Strictly less than MAX_CONTEXT_BYTES so the latest appended line plus its preceding `\n` always fits.
export const MAX_ROOM_LOG_LINE_BYTES = 8_191;

export class RoomDomainError extends Schema.TaggedError<RoomDomainError>()("RoomDomainError", {
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isRoomDomainError = Schema.is(RoomDomainError);

export type ByteReader = {
  readonly read: (
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ readonly bytesRead: number }>;
};

export const expectedProjectTeamWorkflowName = (workspaceRoot: string): string =>
  `${newProjectFolderName(NodePath.basename(workspaceRoot.replace(/[\\/]+$/, "")))}-team`;

export const getFsErrorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

export const boundLogId = (id: string): string =>
  id.length <= 64 ? id : `${id.slice(0, 64)}...(${id.length})`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const serializeRoomLogEntry = (entry: Record<string, string>): string => {
  const serialized = `${JSON.stringify(entry)}\n`;
  const lineBytes = Buffer.byteLength(serialized, "utf8");
  if (lineBytes > MAX_ROOM_LOG_LINE_BYTES) {
    throw new RoomDomainError({
      problem: `Serialized room note exceeds ${MAX_ROOM_LOG_LINE_BYTES} UTF-8 bytes (${lineBytes} bytes).`,
    });
  }
  return serialized;
};

export const readExact = async (
  handle: ByteReader,
  length: number,
  position: number,
): Promise<Buffer> => {
  const buf = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error("Unexpected EOF while reading room log.");
    offset += bytesRead;
  }
  return buf;
};

// Only genuine absence (ENOENT on both realpath and lstat) returns null; dangling links and malformed parents fail.
const realpathIfMissing = async (target: string): Promise<string | null> => {
  try {
    return await fsP.realpath(target);
  } catch (error) {
    if (getFsErrorCode(error) !== "ENOENT") throw error;
    const exists = await fsP.lstat(target).then(
      () => true,
      (lstatError) => getFsErrorCode(lstatError) !== "ENOENT",
    );
    if (exists) throw error;
    return null;
  }
};

const resolveDirInRoot = async (
  realRoot: string,
  dirName: string,
  create: boolean,
): Promise<string | null> => {
  const dir = NodePath.resolve(realRoot, dirName);
  let realDir = await realpathIfMissing(dir);
  if (realDir === null) {
    if (!create) return null;
    await fsP.mkdir(dir, { recursive: true });
    realDir = await fsP.realpath(dir);
  }
  if (!isPathWithinRoot(realDir, realRoot)) {
    throw new RoomDomainError({ problem: `${dirName} escapes workspaceRoot.` });
  }
  if (!(await fsP.stat(realDir)).isDirectory()) {
    throw new RoomDomainError({ problem: `${dirName} is not a directory.` });
  }
  return realDir;
};

const resolveInRoot = async (
  workspaceRoot: string,
  dirName: string,
  fileName: string,
): Promise<string | null> => {
  const realRoot = await realpathIfMissing(workspaceRoot);
  const realDir = realRoot ? await resolveDirInRoot(realRoot, dirName, false) : null;
  const realFile = realDir ? await realpathIfMissing(NodePath.resolve(realDir, fileName)) : null;
  if (realFile !== null && !isPathWithinRoot(realFile, realDir!)) {
    throw new RoomDomainError({ problem: `${dirName}/${fileName} escapes workspaceRoot.` });
  }
  return realFile;
};

const withRegularFile = async <A>(
  realFile: string,
  fn: (handle: NodeFS.promises.FileHandle, size: number) => Promise<A>,
): Promise<A> => {
  const handle = await fsP.open(realFile, "r").catch((cause: unknown) => {
    if (getFsErrorCode(cause) === "EISDIR") {
      throw new RoomDomainError({ problem: `${ROOM_LOG_REL} is not a regular file.`, cause });
    }
    throw cause;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new RoomDomainError({ problem: `${ROOM_LOG_REL} is not a regular file.` });
    }
    return await fn(handle, stat.size);
  } finally {
    await handle.close();
  }
};

export const readTeamWorkflowName = async (workspaceRoot: string): Promise<string | null> => {
  const realFile = await resolveInRoot(workspaceRoot, "team", "team.json");
  if (realFile === null) return null;
  const stat = await fsP.stat(realFile);
  if (!stat.isFile()) {
    throw new RoomDomainError({ problem: "team/team.json is not a regular file." });
  }
  if (stat.size > 65_536) {
    throw new RoomDomainError({ problem: "team/team.json exceeds maximum allowed size." });
  }
  const rawText = await fsP.readFile(realFile, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new RoomDomainError({ problem: "team/team.json is not valid JSON.", cause });
  }
  const raw = isRecord(parsed) ? parsed["teamWorkflow"] : undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new RoomDomainError({
      problem: 'team/team.json must declare a non-empty string "teamWorkflow".',
    });
  }
  return raw.trim();
};

export const readBoundedRoomContext = async (
  workspaceRoot: string,
): Promise<ReadonlyArray<Record<string, unknown>>> => {
  const realFile = await resolveInRoot(workspaceRoot, ".jeongu", "room-log.ndjson");
  if (realFile === null) return [];
  return withRegularFile(realFile, async (handle, size) => {
    if (size === 0) return [];
    const start = Math.max(0, size - MAX_CONTEXT_BYTES);
    const raw = await readExact(handle, size - start, start);
    const nl = start > 0 ? raw.indexOf(0x0a) : -1;
    if (start > 0 && nl === -1) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const line of (start > 0 ? raw.subarray(nl + 1) : raw).toString("utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) out.push(parsed);
      } catch {
        // Ignore partial lines.
      }
    }
    return out.slice(-MAX_CONTEXT_ENTRIES);
  });
};

export const appendRoomLogLine = async (
  workspaceRoot: string,
  serializedLine: string,
): Promise<void> => {
  if (!serializedLine.endsWith("\n") || serializedLine.slice(0, -1).includes("\n")) {
    throw new RoomDomainError({ problem: "Room note must be a single newline-terminated record." });
  }
  const lineBytes = Buffer.byteLength(serializedLine, "utf8");
  if (lineBytes > MAX_ROOM_LOG_LINE_BYTES) {
    throw new RoomDomainError({
      problem: `Serialized room note exceeds ${MAX_ROOM_LOG_LINE_BYTES} UTF-8 bytes (${lineBytes} bytes).`,
    });
  }
  const realRoot = await realpathIfMissing(workspaceRoot);
  if (realRoot === null) {
    throw new RoomDomainError({ problem: "Project workspaceRoot does not exist on disk." });
  }
  const realDir = (await resolveDirInRoot(realRoot, ".jeongu", true))!;
  const logPath = NodePath.resolve(realDir, "room-log.ndjson");
  const existing = await realpathIfMissing(logPath);
  if (existing !== null && !isPathWithinRoot(existing, realDir)) {
    throw new RoomDomainError({ problem: `${ROOM_LOG_REL} escapes workspaceRoot.` });
  }
  const needsNl =
    existing !== null &&
    (await withRegularFile(
      existing,
      async (handle, size) => size > 0 && (await readExact(handle, 1, size - 1))[0] !== 0x0a,
    ));
  await fsP.appendFile(existing ?? logPath, `${needsNl ? "\n" : ""}${serializedLine}`, "utf8");
};
