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
import { workspacePromptParagraph } from "./workspacePrompts";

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
  rescan: vi.fn().mockResolvedValue({ _tag: "Success" }),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => query }));
vi.mock("../../state/server", () => ({ serverEnvironment: { toolsList: () => null } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => query.rescan }));

it("opens by task, preserves the draft on Escape, and inserts only the chosen prompt", async () => {
  const onInsert = vi.fn((_text: string) => true);
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
  const cancelHeldSend = vi.fn();
  const props = {
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("test"),
    provider: ProviderInstanceId.make("codex"),
    projectName: "Fixture",
    cwd: "/fixture",
    checkWorkspaceSkills: vi.fn(),
    providerName: "Codex",
    threadId: null,
    scanning: false,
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
    <form
      onSubmit={onSubmit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) cancelHeldSend();
      }}
    >
      <WorkspacePromptsPicker {...props} />
    </form>,
  );
  const trigger = screen.getByRole("button", { name: "Workspace prompts" });
  await trigger.click();
  expect(props.checkWorkspaceSkills).toHaveBeenCalledTimes(1);
  await expect.element(page.getByText("Fixture · Provider: Codex")).toBeVisible();
  await page.getByRole("textbox").fill("archive");
  await userEvent.keyboard("{Escape}");
  expect(onInsert).not.toHaveBeenCalled();
  expect(cancelHeldSend).not.toHaveBeenCalled();
  await trigger.click();
  await page.getByRole("button", { name: "Browse skills, plugins and tools" }).click();
  await page.getByRole("button", { name: "Refresh catalog" }).click();
  expect(query.rescan).toHaveBeenCalledWith({
    environmentId: props.environmentId,
    input: { instanceId: props.provider, cwd: "/fixture", fresh: true },
  });
  expect(onInsert).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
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

it("keeps starters usable while loading and appends a user-selected skill to an occupied draft", async () => {
  const cached = query.data;
  let draft = "Review this branch";
  const onInsert = (text: string) => {
    draft += workspacePromptParagraph(draft, text);
    return true;
  };
  try {
    query.data = null;
    const picker = (scanning: boolean) => (
      <WorkspacePromptsPicker
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("fixture")}
        projectName="Fixture"
        cwd={null}
        checkWorkspaceSkills={() => {}}
        provider={ProviderInstanceId.make("claude")}
        providerName="Claude"
        threadId={null}
        scanning={scanning}
        onInsert={onInsert}
        skills={[
          {
            name: "deslop",
            path: "/skills/deslop/SKILL.md",
            enabled: true,
            userInvocationOnly: true,
          },
        ]}
      />
    );
    await using screen = await render(picker(true));
    await screen.getByRole("button", { name: "Workspace prompts" }).click();
    await expect.element(page.getByRole("button", { name: /Audit this workspace/ })).toBeEnabled();
    await page.getByRole("button", { name: "Browse skills, plugins and tools" }).click();
    await expect.element(page.getByText(/Reading inventory/)).toBeVisible();
    expect(page.getByRole("button", { name: /deslop Skill/ }).query()).toBeNull();
    query.data = cached;
    await screen.rerender(picker(false));
    await page.getByRole("button", { name: /deslop Skill/ }).click();
    expect(draft).toBe("Review this branch\n\n$deslop ");
  } finally {
    query.data = cached;
  }
});
