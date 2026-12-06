import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type AgentToolsList,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { WorkspacePromptsPicker } from "./WorkspacePromptsPicker";

const query = vi.hoisted(() => ({
  data: {
    skills: [],
    mcpServers: [
      {
        name: "blender",
        enabled: true,
        settingsEnabled: true,
        definedBy: "settings",
        summary: "unused transport",
      },
    ],
  } as AgentToolsList | null,
  error: null,
  refresh: vi.fn(),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => query }));
vi.mock("../../state/server", () => ({ serverEnvironment: { toolsList: () => null } }));

it("opens by task, preserves the draft on Escape, and inserts only the chosen prompt", async () => {
  const onInsert = vi.fn((_text: string) => true);
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
  const props = {
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("test"),
    provider: ProviderInstanceId.make("codex"),
    projectName: "Fixture",
    providerName: "Codex",
    threadId: null,
    scanning: false,
    hasDraft: true,
    onInsert,
    skills: [
      {
        name: "superpowers:brainstorming",
        path: "C:/profile/.codex/plugins/cache/superpowers-dev/superpowers/7/skills/brainstorming/SKILL.md",
        enabled: true,
      },
    ],
  };
  await using screen = await render(
    <form onSubmit={onSubmit}>
      <WorkspacePromptsPicker {...props} />
    </form>,
  );
  const trigger = screen.getByRole("button", { name: "Workspace prompts" });
  await trigger.click();
  await page.getByRole("textbox").fill("archive");
  await userEvent.keyboard("{Escape}");
  expect(onInsert).not.toHaveBeenCalled();
  await trigger.click();
  await page.getByRole("button", { name: "Browse skills, plugins and tools" }).click();
  await expect.element(page.getByRole("button", { name: /superpowers Plugin/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /blender MCP connection/ })).toBeVisible();
  await page.getByRole("textbox").fill("reorganize files");
  const plan = page.getByRole("button", { name: /Plan a file reorganization/ });
  (plan.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onInsert).toHaveBeenCalledTimes(1);
  expect(onInsert.mock.calls[0]?.[0]).toContain("Leave all files in place.");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("keeps starters usable while loading and copies an explicit invocation if a draft is occupied", async () => {
  const cached = query.data;
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const onInsert = vi.fn(() => true);
  try {
    query.data = null;
    await using screen = await render(
      <WorkspacePromptsPicker
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("fixture")}
        projectName="Fixture"
        provider={ProviderInstanceId.make("claude")}
        providerName="Claude"
        threadId={null}
        scanning
        hasDraft
        onInsert={onInsert}
        skills={[
          {
            name: "deslop",
            path: "/skills/deslop/SKILL.md",
            enabled: true,
            userInvocationOnly: true,
          },
        ]}
      />,
    );
    await screen.getByRole("button", { name: "Workspace prompts" }).click();
    await expect.element(page.getByRole("button", { name: /Audit this workspace/ })).toBeEnabled();
    await page.getByRole("button", { name: "Browse skills, plugins and tools" }).click();
    await expect.element(page.getByText(/Reading inventory/)).toBeVisible();
    await page.getByRole("button", { name: /deslop Skill/ }).click();
    expect(writeText).toHaveBeenCalledWith("$deslop ");
    expect(onInsert).not.toHaveBeenCalled();
  } finally {
    query.data = cached;
    writeText.mockRestore();
  }
});
