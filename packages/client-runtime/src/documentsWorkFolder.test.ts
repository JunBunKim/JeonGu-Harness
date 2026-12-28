import { expect, it } from "vite-plus/test";

import {
  canClearDocumentsWorkFolder,
  canSaveDocumentsWorkFolder,
  isDocumentsWorkFolderLocked,
  validateDocumentsWorkFolderDraft,
} from "./documentsWorkFolder.ts";

it.each([
  ["  Agent Work ", "Agent Work"],
  ["작업 폴더 📁", "작업 폴더 📁"],
  ["v1.2", "v1.2"],
  ["   ", ""],
])("accepts %j as %j", (draft, value) => {
  expect(validateDocumentsWorkFolderDraft(draft)).toEqual({ ok: true, value });
});

it.each(["a/b", "a\\b", "C:", ".", "..", "Work.", "Work. ", "a\u0000b", "Work\n", "a\ud800"])(
  "rejects %j",
  (draft) => {
    expect(validateDocumentsWorkFolderDraft(draft).ok).toBe(false);
  },
);

it("locks only on the managed limit", () => {
  const managedPolicy = { organization: "Acme", lockedSettings: [] };
  expect(isDocumentsWorkFolderLocked({ managedPolicy })).toBe(false);
  expect(
    isDocumentsWorkFolderLocked({
      managedPolicy: { ...managedPolicy, limits: { documentsWorkFolderLocked: true } },
    }),
  ).toBe(true);
});

const edit = (documentsWorkFolder: string, status: "ok" | "unconfirmed" = "ok") => ({
  state: { documentsWorkFolder, status },
  locked: false,
  canWrite: true,
  saving: false,
});

it.each([
  ["a new name", edit("Work"), "Agents", true, true],
  ["the saved name with spaces", edit("Work"), " Work ", false, true],
  ["an emptied field", edit("Work"), "", true, true],
  ["an invalid name", edit("Work"), "a/b", false, true],
  ["nothing saved or typed", edit(""), "", false, false],
  ["the same name while unconfirmed", edit("Work", "unconfirmed"), "Work", true, true],
  ["an empty field while unconfirmed", edit("", "unconfirmed"), "", false, true],
  ["a managed lock", { ...edit("Work", "unconfirmed"), locked: true }, "Agents", false, false],
  ["a read-only connection", { ...edit("Work"), canWrite: false }, "Agents", false, false],
  ["a save in progress", { ...edit("Work"), saving: true }, "Agents", false, false],
])("offers Save and Turn off for %s", (_name, input, draft, save, clear) => {
  expect(canSaveDocumentsWorkFolder({ ...input, draft })).toBe(save);
  expect(canClearDocumentsWorkFolder(input)).toBe(clear);
});
