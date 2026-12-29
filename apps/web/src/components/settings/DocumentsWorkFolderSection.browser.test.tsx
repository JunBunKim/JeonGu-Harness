import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SafetyFloorDocumentsState,
  SafetyFloorSettingsError,
  type ServerConfig,
} from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";

import { render, type Screen } from "../../../test/render";
import { DocumentsWorkFolderSection } from "./DocumentsWorkFolderSection";

function setup({
  canWrite = true,
  error,
}: { canWrite?: boolean; error?: SafetyFloorSettingsError } = {}) {
  const saved: Array<string> = [];
  const permission = Atom.make(canWrite);
  const section = (
    documentsWorkFolder: string,
    status: SafetyFloorDocumentsState["status"] = "ok",
    config: Pick<ServerConfig, "managedPolicy"> = {},
  ) => (
    <DocumentsWorkFolderSection
      environments={[
        {
          environmentId: EnvironmentId.make("env"),
          label: "Desk",
          serverConfig: { documentsWorkFolder: { documentsWorkFolder, status }, ...config },
        },
        { environmentId: EnvironmentId.make("old"), label: "Old server", serverConfig: {} },
      ]}
      saveFolder={{
        label: "save",
        permissionAtom: () => permission,
        run: (_registry, { input }) =>
          Effect.suspend(() => {
            saved.push(input.documentsWorkFolder);
            return error ? Effect.fail(error) : Effect.succeed({ ...input, status: "ok" as const });
          }),
      }}
    />
  );
  return { saved, section };
}

const field = (screen: Screen) => screen.getByRole("textbox", { name: "Folder name" });
const saveButton = (screen: Screen) => screen.getByRole("button", { name: "Save" });
const clearButton = (screen: Screen) => screen.getByRole("button", { name: "Turn off" });

it("edits and turns off the Documents work folder", async () => {
  const { saved, section } = setup();
  await using screen = await render(section("Work"));
  // Two environments are selected (Desk + Old server), so the heading names the target.
  await expect.element(screen.getByText("Documents work folder · Desk")).toBeVisible();
  await expect.element(field(screen)).toHaveValue("Work");
  await expect.element(saveButton(screen)).toBeDisabled();

  await field(screen).fill("a/b");
  await expect.element(screen.getByText(/^Enter the name of one folder/)).toBeVisible();
  await expect.element(saveButton(screen)).toBeDisabled();

  await field(screen).fill(" Agents ");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await saveButton(screen).click();
  expect(saved).toEqual(["Agents"]);
  await screen.rerender(section("Agents"));
  await expect.element(field(screen)).toHaveValue("Agents");

  await clearButton(screen).click();
  expect(saved).toEqual(["Agents", ""]);
  await screen.rerender(section(""));
  await expect.element(field(screen)).toHaveValue("");
  await expect.element(clearButton(screen)).toBeDisabled();
});

it("keeps the typed folder and the server's reason when a save or turn-off fails", async () => {
  const failure = new SafetyFloorSettingsError({ reason: "not-saved" });
  const { section } = setup({ error: failure });
  await using screen = await render(section("Work"));
  await field(screen).fill("Agents");
  await saveButton(screen).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent(failure.message);
  await expect.element(field(screen)).toHaveValue("Agents");
  await expect.element(saveButton(screen)).toBeEnabled();

  await field(screen).fill("a/b");
  await clearButton(screen).click();
  await expect.element(screen.getByRole("alert").getByText(failure.message)).toBeVisible();
  await expect
    .element(screen.getByRole("alert").getByText(/^Enter the name of one folder/))
    .toBeVisible();
});

it("disables every control under a managed lock or without write access", async () => {
  const { section } = setup();
  const managedPolicy = {
    organization: "Acme",
    lockedSettings: [],
    limits: { documentsWorkFolderLocked: true as const },
  };
  await using screen = await render(section("Work", "ok", { managedPolicy }));
  await expect.element(screen.getByText("Managed by Acme.")).toBeVisible();
  for (const control of [field, saveButton, clearButton]) {
    await expect.element(control(screen)).toBeDisabled();
  }

  await using readOnly = await render(setup({ canWrite: false }).section("Work"));
  await expect.element(readOnly.getByText(/This connection can't change/)).toBeVisible();
  for (const control of [field, saveButton, clearButton]) {
    await expect.element(control(readOnly)).toBeDisabled();
  }
});

it("warns while protection is unconfirmed and lets the same folder be saved again", async () => {
  const { saved, section } = setup();
  await using screen = await render(section("Work", "unconfirmed"));
  const warning = screen.getByText(/protection fails closed/);
  await expect.element(warning).toBeVisible();
  await saveButton(screen).click();
  expect(saved).toEqual(["Work"]);
  await screen.rerender(section("Work"));
  await expect.element(warning).not.toBeInTheDocument();
});
