import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { directDraftKey, makeDirectDrafts, makeRoomDrafts, roomDraftKey } from "./jeonguDrafts.ts";

function memoryStorage(entries = new Map<string, string>()) {
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
    removeItem: (key: string) => void entries.delete(key),
  };
}
const place = {
  environmentId: EnvironmentId.make("pc-1"),
  projectId: ProjectId.make("p1"),
  workspaceRoot: "C:\\work\\app",
  botId: "maker",
  threadId: ThreadId.make("t1"),
};
const key = roomDraftKey(place);

it("never shares a draft between computers, projects, folders, bots or threads", () => {
  const others = [
    { environmentId: EnvironmentId.make("pc-2") },
    { projectId: ProjectId.make("p2") },
    { workspaceRoot: "C:\\work\\app2" },
  ];
  expect(new Set([key, ...others.map((o) => roomDraftKey({ ...place, ...o }))]).size).toBe(4);
  const direct = [{}, ...others, { botId: "critic" }, { threadId: ThreadId.make("t2") }];
  expect(new Set(direct.map((o) => directDraftKey({ ...place, ...o }))).size).toBe(6);
  expect(roomDraftKey({ ...place, workspaceRoot: "c:/work/app/" })).toBe(key);
});

it("reuses a mission's key after a reload until its text is edited or sent", () => {
  const storage = memoryStorage();
  let made = 0;
  const reload = () =>
    makeRoomDrafts(
      () => storage,
      () => `key-${++made}`,
    );
  const before = reload();
  before.edit(key, "ship it");
  expect(before.startSend(key)).toBe("key-1");

  const after = reload();
  expect(after.read(key).text).toBe("ship it");
  expect(after.startSend(key)).toBe("key-1");
  after.edit(key, "ship something else");
  after.finishSend(key, "key-1");
  expect(after.read(key).text).toBe("ship something else");
  expect(after.startSend(key)).toBe("key-2");
  after.finishSend(key, "key-2");
  expect(after.read(key).text).toBe("");
  expect(storage.entries.size).toBe(0);
});

it("keeps drafts when storage is broken or full, and never restores older text", () => {
  const storage = memoryStorage();
  makeDirectDrafts(() => storage).update(key, { text: "older", sending: true });
  expect(makeDirectDrafts(() => storage).read(key)).toMatchObject({
    text: "older",
    sending: false,
  });

  const full = () => ({
    ...storage,
    setItem: () => {
      throw new Error("full");
    },
  });
  const drafts = makeDirectDrafts(full);
  drafts.update(key, { text: "newer" });
  expect(drafts.read(key).text).toBe("newer");
  expect(makeDirectDrafts(() => storage).read(key).text).toBe("");

  const broken = { ...storage, getItem: () => "{broken" };
  expect(makeDirectDrafts(() => broken).read(key).text).toBe("");
});
