import { expect, it } from "vite-plus/test";

import {
  canClearDocumentsWorkFolder,
  canSaveDocumentsWorkFolder,
  documentsWorkFolderHeadingLabel,
  documentsWorkFolderTargetLabel,
  isDocumentsWorkFolderLocked,
} from "./documentsWorkFolder.ts";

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

it("disambiguates duplicate environment labels by host, url, or id", () => {
  const hostA = { environmentId: "env-a", label: "devbox", displayUrl: "https://a.example:3773" };
  const hostB = { environmentId: "env-b", label: "devbox", displayUrl: "https://b.example:3773" };
  const desk = { environmentId: "desk", label: "Desk", displayUrl: "https://desk.example:3773" };
  expect(documentsWorkFolderTargetLabel(desk, [desk, hostA])).toBe("Desk");
  expect(documentsWorkFolderTargetLabel(hostA, [hostA, hostB])).toBe("devbox · a.example:3773");
  expect(documentsWorkFolderTargetLabel(hostB, [hostA, hostB])).toBe("devbox · b.example:3773");

  const pathA = { environmentId: "env-a", label: "devbox", displayUrl: "https://h.example/a" };
  const pathB = { environmentId: "env-b", label: "devbox", displayUrl: "https://h.example/b" };
  expect(documentsWorkFolderTargetLabel(pathA, [pathA, pathB])).toBe(
    "devbox · https://h.example/a",
  );

  const sameA = { environmentId: "env-a", label: "devbox", displayUrl: null };
  const sameB = { environmentId: "env-b", label: "devbox", displayUrl: null };
  expect(documentsWorkFolderTargetLabel(sameA, [sameA, sameB])).toBe("devbox · env-a");

  expect(documentsWorkFolderHeadingLabel(desk, [desk], [desk, hostA])).toBeNull();
  expect(documentsWorkFolderHeadingLabel(hostA, [hostA], [hostA, hostB])).toBe(
    "devbox · a.example:3773",
  );
});
