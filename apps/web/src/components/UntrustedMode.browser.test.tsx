import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { UntrustedModeSections } from "./UntrustedMode";

const environment = (label: string, serverConfig: Pick<ServerConfig, "untrustedMode">) => ({
  environmentId: EnvironmentId.make(label),
  label,
  displayUrl: null,
  connection: { phase: "connected" as const },
  serverConfig,
});

it("shows a read-only settings section for untrusted servers only", async () => {
  const repositoryPath = "C:\\audited\\acme-site";
  const normal = environment("Normal", {});
  const desk = environment("Desk", {
    untrustedMode: { repositoryPath, worktreeSubmodulesLocked: "none" },
  });

  await using screen = await render(<UntrustedModeSections environments={[normal]} />);
  await expect.element(screen.getByText(/^Untrusted session/)).not.toBeInTheDocument();

  await screen.rerender(<UntrustedModeSections environments={[desk, normal]} />);
  await expect
    .element(screen.getByRole("heading", { name: "Untrusted session · Desk" }))
    .toBeVisible();
  await expect.element(screen.getByText(repositoryPath)).toBeVisible();
  await expect.element(screen.getByText("Locked off (none)")).toBeVisible();
  expect(screen.container.querySelector("button, input")).toBeNull();
});
