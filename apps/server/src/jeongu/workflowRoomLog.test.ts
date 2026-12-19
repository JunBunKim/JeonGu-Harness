// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem and dangling-link containment tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  appendRoomLogLine,
  MAX_ROOM_LOG_LINE_BYTES,
  readBoundedRoomContext,
  readExact,
  readTeamWorkflowName,
  RoomDomainError,
  serializeRoomLogEntry,
} from "./workflowRoomLog.ts";

describe("workflowRoomLog", () => {
  it("readExact loops across short reads and throws on unexpected EOF", async () => {
    const src = Buffer.from("0123456789abcdef", "utf8");
    const reader = (limit: number) => ({
      read: async (buf: Buffer, off: number, len: number, pos: number) => {
        const bytesRead = Math.max(0, Math.min(len, 3, limit - pos));
        src.copy(buf, off, pos, pos + bytesRead);
        return { bytesRead };
      },
    });
    assert.strictEqual((await readExact(reader(16), 10, 4)).toString("utf8"), "456789abcd");
    const err = await readExact(reader(8), 10, 2).catch((e: unknown) => e);
    assert.include((err as Error).message, "Unexpected EOF");
  });

  it("enforces UTF-8 byte boundary survival, pre-write rejection, safe JSON errors, and path containment", async () => {
    const base = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-room-log-"));
    try {
      const rootA = NodePath.join(base, "a");
      const rootB = NodePath.join(base, "b");
      await NodeFS.promises.mkdir(NodePath.join(rootA, "team"), { recursive: true });
      await NodeFS.promises.mkdir(NodePath.join(rootB, "team"), { recursive: true });

      // Invalid JSON in team.json raises bounded RoomDomainError without leaking file content.
      await NodeFS.promises.writeFile(
        NodePath.join(rootA, "team", "team.json"),
        '{"secret":"DO_NOT_LEAK"',
      );
      const badJson = await readTeamWorkflowName(rootA).catch((e: unknown) => e);
      assert.instanceOf(badJson, RoomDomainError);
      assert.include((badJson as RoomDomainError).problem, "not valid JSON");
      assert.notInclude((badJson as RoomDomainError).problem, "DO_NOT_LEAK");

      // Seed >16 KB multibyte UTF-8 log with unterminated partial line; exact 8,191-byte record survives read.
      const dirA = NodePath.join(rootA, ".jeongu");
      const logA = NodePath.join(dirA, "room-log.ndjson");
      await NodeFS.promises.mkdir(dirA, { recursive: true });
      await NodeFS.promises.writeFile(logA, `${"한".repeat(6000)}\n{"partial":`);
      const firstLine = serializeRoomLogEntry({ at: "1970-01-01T00:00:00.000Z", note: "n-0\nl2" });
      await appendRoomLogLine(rootA, firstLine);

      const probe = serializeRoomLogEntry({
        at: "1970-01-01T00:00:00.000Z",
        botId: "m",
        note: "\u0001".repeat(1350),
      });
      const exactNote = `${"\u0001".repeat(1350)}${"a".repeat(MAX_ROOM_LOG_LINE_BYTES - Buffer.byteLength(probe, "utf8"))}`;
      const exactLine = serializeRoomLogEntry({
        at: "1970-01-01T00:00:00.000Z",
        botId: "m",
        note: exactNote,
      });
      assert.strictEqual(Buffer.byteLength(exactLine, "utf8"), MAX_ROOM_LOG_LINE_BYTES);
      await appendRoomLogLine(rootA, exactLine);
      const sizeAfterExact = (await NodeFS.promises.stat(logA)).size;

      // 8,192-byte serialized record fails before writing to disk.
      const tooBig = await appendRoomLogLine(rootA, `${exactLine.slice(0, -1)}a\n`).catch(
        (e: unknown) => e,
      );
      assert.instanceOf(tooBig, RoomDomainError);
      assert.strictEqual((await NodeFS.promises.stat(logA)).size, sizeAfterExact);

      const context = await readBoundedRoomContext(rootA);
      assert.strictEqual(context.length, 2);
      assert.strictEqual(context[1]?.["note"], exactNote);

      // Malformed parent (`.jeongu` as regular file) fails both read and write.
      const dirB = NodePath.join(rootB, ".jeongu");
      await NodeFS.promises.writeFile(dirB, "not-a-dir");
      const readMalformed = await readBoundedRoomContext(rootB).catch((e: unknown) => e);
      const writeMalformed = await appendRoomLogLine(rootB, firstLine).catch((e: unknown) => e);
      assert.include((readMalformed as RoomDomainError).problem, "not a directory");
      assert.include((writeMalformed as RoomDomainError).problem, "not a directory");

      // Dangling link at room-log.ndjson is rejected on read and write without creating target outside root.
      await NodeFS.promises.rm(dirB);
      await NodeFS.promises.mkdir(dirB, { recursive: true });
      const outside = NodePath.join(base, "outside-missing");
      await NodeFS.promises.symlink(outside, NodePath.join(dirB, "room-log.ndjson"), "junction");
      assert.isNotNull(await readBoundedRoomContext(rootB).catch((e: unknown) => e));
      assert.isNotNull(await appendRoomLogLine(rootB, firstLine).catch((e: unknown) => e));
      assert.isFalse(NodeFS.existsSync(outside));
    } finally {
      await NodeFS.promises.rm(base, { recursive: true, force: true });
    }
  });
});
