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
          displayUrl: "https://desk.example:3773",
          connection: { phase: "connected" },
          serverConfig: { documentsWorkFolder: { documentsWorkFolder, status }, ...config },
        },
        {
          environmentId: EnvironmentId.make("old"),
          label: "Old server",
          displayUrl: "https://old.example:3773",
          connection: { phase: "connected" },
          serverConfig: {},
        },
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

it("distinguishes duplicate server names and names the online target when another is offline", async () => {
  const permission = Atom.make(true);
  const saveFolder = {
    label: "save",
    permissionAtom: () => permission,
    run: () => Effect.succeed({ documentsWorkFolder: "", status: "ok" as const }),
  };

  await using duplicates = await render(
    <DocumentsWorkFolderSection
      environments={[
        {
          environmentId: EnvironmentId.make("env-a"),
          label: "devbox",
          displayUrl: "https://a.example:3773",
          connection: { phase: "connected" },
          serverConfig: { documentsWorkFolder: { documentsWorkFolder: "WorkA", status: "ok" } },
        },
        {
          environmentId: EnvironmentId.make("env-b"),
          label: "devbox",
          displayUrl: "https://b.example:3773",
          connection: { phase: "connected" },
          serverConfig: { documentsWorkFolder: { documentsWorkFolder: "WorkB", status: "ok" } },
        },
      ]}
      saveFolder={saveFolder}
    />,
  );
  await expect
    .element(duplicates.getByText("Documents work folder · devbox · a.example:3773"))
    .toBeVisible();
  await expect
    .element(duplicates.getByText("Documents work folder · devbox · b.example:3773"))
    .toBeVisible();

  const deskAndLaptop = (deskOnline: boolean) => (
    <DocumentsWorkFolderSection
      environments={[
        {
          environmentId: EnvironmentId.make("desk"),
          label: "Desk",
          displayUrl: "https://desk.example:3773",
          connection: { phase: deskOnline ? "connected" : "offline" },
          serverConfig: { documentsWorkFolder: { documentsWorkFolder: "DeskWork", status: "ok" } },
        },
        {
          environmentId: EnvironmentId.make("laptop"),
          label: "Laptop",
          displayUrl: "https://laptop.example:3773",
          connection: { phase: deskOnline ? "offline" : "connected" },
          serverConfig: {
            documentsWorkFolder: { documentsWorkFolder: "LaptopWork", status: "ok" },
          },
        },
      ]}
      saveFolder={saveFolder}
    />
  );

  await using partial = await render(deskAndLaptop(true));
  await expect.element(partial.getByText("Documents work folder · Desk")).toBeVisible();
  await expect.element(partial.getByText("Documents work folder · Laptop")).not.toBeInTheDocument();

  await partial.rerender(deskAndLaptop(false));
  await expect.element(partial.getByText("Documents work folder · Laptop")).toBeVisible();
  await expect.element(partial.getByText("Documents work folder · Desk")).not.toBeInTheDocument();
});
