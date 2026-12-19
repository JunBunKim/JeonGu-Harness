// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem and dangling-link containment tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  appendRoomLogLine,
  readBoundedRoomContext,
  readExact,
  readTeamWorkflowName,
  RoomDomainError,
  serializeRoomLogEntry,
} from "./workflowRoomLog.ts";

const expectReject = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("Expected promise to reject");
};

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
    const err = await expectReject(readExact(reader(8), 10, 2));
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
      const badJson = await expectReject(readTeamWorkflowName(rootA));
      assert.instanceOf(badJson, RoomDomainError);
      assert.include((badJson as RoomDomainError).problem, "not valid JSON");
      assert.notInclude((badJson as RoomDomainError).problem, "DO_NOT_LEAK");

      // Seed >16 KB multibyte UTF-8 log with unterminated partial line; exact 8,191-byte multilingual record survives.
      const dirA = NodePath.join(rootA, ".jeongu");
      const logA = NodePath.join(dirA, "room-log.ndjson");
      await NodeFS.promises.mkdir(dirA, { recursive: true });
      await NodeFS.promises.writeFile(logA, `${"한".repeat(6000)}\n{"partial":`);
      const firstLine = serializeRoomLogEntry({ at: "1970-01-01T00:00:00.000Z", note: "n-0\nl2" });
      await appendRoomLogLine(rootA, firstLine);

      const baseMulti = "한".repeat(2710);
      const baseJson = `${JSON.stringify({ at: "1970-01-01T00:00:00.000Z", botId: "m", note: baseMulti })}\n`;
      const exactNote = `${baseMulti}${"a".repeat(8_191 - Buffer.byteLength(baseJson, "utf8"))}`;
      const exactLine = serializeRoomLogEntry({
        at: "1970-01-01T00:00:00.000Z",
        botId: "m",
        note: exactNote,
      });
      // String length is far below 8,191 while UTF-8 byte length is exactly 8,191.
      assert.isBelow(exactLine.length, 8_191);
      assert.strictEqual(Buffer.byteLength(exactLine, "utf8"), 8_191);
      await appendRoomLogLine(rootA, exactLine);
      const sizeAfterExact = (await NodeFS.promises.stat(logA)).size;

      // Valid JSON 8,192-byte multilingual record fails in both serializer and writer before mutating disk.
      const overEntry = { at: "1970-01-01T00:00:00.000Z", botId: "m", note: `${exactNote}a` };
      assert.throws(() => serializeRoomLogEntry(overEntry), RoomDomainError);
      const overLine = `${JSON.stringify(overEntry)}\n`;
      assert.isBelow(overLine.length, 8_192);
      assert.strictEqual(Buffer.byteLength(overLine, "utf8"), 8_192);
      const tooBig = await expectReject(appendRoomLogLine(rootA, overLine));
      assert.instanceOf(tooBig, RoomDomainError);
      assert.strictEqual((await NodeFS.promises.stat(logA)).size, sizeAfterExact);

      const context = await readBoundedRoomContext(rootA);
      assert.strictEqual(context.length, 2);
      assert.strictEqual(context[1]?.["note"], exactNote);

      // Malformed parent (`.jeongu` as regular file) fails both read and write.
      const dirB = NodePath.join(rootB, ".jeongu");
      await NodeFS.promises.writeFile(dirB, "not-a-dir");
      const readMalformed = await expectReject(readBoundedRoomContext(rootB));
      const writeMalformed = await expectReject(appendRoomLogLine(rootB, firstLine));
      assert.include((readMalformed as RoomDomainError).problem, "not a directory");
      assert.include((writeMalformed as RoomDomainError).problem, "not a directory");

      // Dangling link at room-log.ndjson rejects on both read and write without creating target outside root.
      await NodeFS.promises.rm(dirB);
      await NodeFS.promises.mkdir(dirB, { recursive: true });
      const outside = NodePath.join(base, "outside-missing");
      await NodeFS.promises.symlink(outside, NodePath.join(dirB, "room-log.ndjson"), "junction");
      const readDangling = await expectReject(readBoundedRoomContext(rootB));
      const writeDangling = await expectReject(appendRoomLogLine(rootB, firstLine));
      assert.strictEqual((readDangling as NodeJS.ErrnoException).code, "ENOENT");
      assert.strictEqual((writeDangling as NodeJS.ErrnoException).code, "ENOENT");
      assert.isFalse(NodeFS.existsSync(outside));
    } finally {
      await NodeFS.promises.rm(base, { recursive: true, force: true });
    }
  });
});
