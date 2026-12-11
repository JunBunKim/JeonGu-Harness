import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type AgentToolsList,
  type AgentToolsListInput,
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
  isPending: false,
  refresh: vi.fn(),
  rescan: vi.fn().mockResolvedValue({ _tag: "Success" }),
  /** Every tools.list input the picker asked for. */
  inputs: [] as AgentToolsListInput[],
  /** The `refresh: true` read of registered project roots. */
  reread: {
    data: null as AgentToolsList | null,
    error: null as string | null,
    isPending: false,
    refresh: vi.fn(),
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { input: AgentToolsListInput } | null) =>
    atom === null
      ? { data: null, error: null, isPending: false, refresh: () => {} }
      : atom.input.refresh
        ? query.reread
        : query,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    toolsList: (target: { input: AgentToolsListInput }) => {
      query.inputs.push(target.input);
      return target;
    },
  },
}));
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
  query.inputs.length = 0;
  await trigger.click();
  expect(props.checkWorkspaceSkills).toHaveBeenCalledTimes(1);
  // Opening asks for the environment's catalog for this project and provider, never a re-read.
  expect(query.inputs.at(-1)).toEqual({
    pickerProvider: props.provider,
    projectId: props.projectId,
    acrossProjects: true,
  });
  expect(query.inputs.some((input) => input.refresh)).toBe(false);
  await expect.element(page.getByText("Fixture · Provider: Codex")).toBeVisible();
  await page.getByRole("textbox").fill("archive");
  await userEvent.keyboard("{Escape}");
  expect(onInsert).not.toHaveBeenCalled();
  expect(cancelHeldSend).not.toHaveBeenCalled();
  await trigger.click();
  await page.getByRole("button", { name: "Browse skills, plugins and tools" }).click();
  await page.getByRole("button", { name: "Refresh catalog" }).click();
  expect(query.rescan).toHaveBeenCalledTimes(1);
  expect(query.rescan).toHaveBeenCalledWith({
    environmentId: props.environmentId,
    input: {
      instanceId: props.provider,
      cwd: "/fixture",
      fresh: true,
      preservePeerSnapshots: true,
    },
  });
  await expect
    .poll(() => query.inputs.at(-1))
    .toEqual({
      pickerProvider: props.provider,
      projectId: props.projectId,
      acrossProjects: true,
      refresh: true,
    });
  await expect
    .element(page.getByText(/This server lists only this project's resources/))
    .toBeVisible();
  expect(onInsert).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: /superpowers Plugin/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /blender MCP connection/ })).toBeVisible();
  await page.getByRole("textbox").fill("im confused");
  const explain = page.getByRole("button", { name: /Explain that plainly/ });
  (explain.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onInsert).toHaveBeenCalledTimes(1);
  expect(onInsert.mock.calls[0]?.[0]).toContain("summarize the last answer in plain words.");
  expect(onSubmit).not.toHaveBeenCalled();
  await trigger.click();
  await page.getByRole("textbox").fill("is it useful or not?");
  await page.getByRole("button", { name: /Is this worth it\?/ }).click();
  expect(onInsert).toHaveBeenCalledTimes(2);
  expect(onInsert.mock.calls[1]?.[0]).toMatch(/^Is this worth continuing\?/);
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
    await expect.element(page.getByRole("button", { name: /Resume this thread/ })).toBeEnabled();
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

it("shows this provider's unconfirmed skill as Checking… until the workspace scan settles it", async () => {
  const cached = query.data;
  const codex = ProviderInstanceId.make("codex");
  const onInsert = vi.fn((_text: string) => true);
  const lemo = "C:/Users/u/.agents/skills/lemo-opuscar/SKILL.md";
  try {
    query.data = {
      skills: [],
      mcpServers: [],
      catalog: {
        partial: false,
        entries: [
          {
            kind: "skill",
            id: `skill:codex:${lemo}`,
            name: "lemo-opuscar",
            description: "Lemo films",
            path: lemo,
            providerId: codex,
            providerName: "Codex",
            enabled: true,
            availableHere: true,
            source: "provider",
          },
          {
            kind: "skill",
            id: "skill:codex:C:/Users/u/.agents/skills/lemo-old/SKILL.md",
            name: "lemo-old",
            path: "C:/Users/u/.agents/skills/lemo-old/SKILL.md",
            providerId: codex,
            providerName: "Codex",
            enabled: false,
            availableHere: false,
            source: "provider",
          },
          {
            kind: "skill",
            id: "skill:claude:C:/Users/u/.claude/skills/lemo-claude/SKILL.md",
            name: "lemo-claude",
            path: "C:/Users/u/.claude/skills/lemo-claude/SKILL.md",
            providerId: ProviderInstanceId.make("claude"),
            providerName: "Claude",
            enabled: true,
            availableHere: false,
            source: "provider",
          },
        ],
      },
    };
    const picker = (scanning: boolean, live: boolean) => (
      <WorkspacePromptsPicker
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("fixture")}
        projectName="Fixture"
        cwd="/fixture"
        checkWorkspaceSkills={() => {}}
        provider={codex}
        providerName="Codex"
        threadId={null}
        scanning={scanning}
        onInsert={onInsert}
        skills={live ? [{ name: "lemo-opuscar", path: lemo, enabled: true }] : []}
      />
    );
    const scanStatus = page.getByText(/^Refreshing workspace skills\. Every registered project/);
    const lemoRow = page.getByText("Skill · Checking… · User-level · Codex");
    const readOnlyHere = page.getByText("Skill · Reference · read-only · User-level · Codex");
    const lemoButton = page.getByRole("button", { name: /^lemo-opuscar Skill/ });
    const expectUnchangedNeighbours = async () => {
      await expect.element(page.getByText(/^Disabled/)).toBeVisible();
      expect(page.getByRole("button", { name: /lemo-old/ }).query()).toBeNull();
      await expect
        .element(
          page.getByRole("button", {
            name: /lemo-claude Skill · Reference · inserts a routing request · User-level · Claude/,
          }),
        )
        .toBeEnabled();
    };

    // Scanning: neither ready nor a stale reference, and nothing to insert.
    await using screen = await render(picker(true, false));
    await screen.getByRole("button", { name: "Workspace prompts" }).click();
    await page.getByRole("textbox").fill("lemo");
    await expect.element(scanStatus).toBeVisible();
    await expect.element(lemoRow).toBeVisible();
    expect(lemoButton.query()).toBeNull();
    expect(page.getByText(/Refresh to check again/).query()).toBeNull();
    // The only read-only label is the disabled entry's.
    expect(readOnlyHere.elements()).toHaveLength(1);
    // The checking row sits with this thread's entries, above everything elsewhere.
    const heading = page.getByText("Elsewhere on this environment").element();
    expect(
      lemoRow.element().compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await expect.element(page.getByRole("button", { name: "Refresh catalog" })).toBeEnabled();
    await expectUnchangedNeighbours();
    await lemoRow.click();
    expect(onInsert).not.toHaveBeenCalled();

    // The scan ended without it: a read-only reference with the refresh hint.
    await screen.rerender(picker(false, false));
    await expect.element(scanStatus).not.toBeInTheDocument();
    await expect
      .element(page.getByText(/Not in this session's current list\. Refresh to check again\./))
      .toBeVisible();
    expect(lemoRow.query()).toBeNull();
    expect(lemoButton.query()).toBeNull();
    expect(readOnlyHere.elements()).toHaveLength(2);

    // A new scan checks again; once it reports the skill, the row is ready and inserts it.
    await screen.rerender(picker(true, false));
    await expect.element(scanStatus).toBeVisible();
    await expect.element(lemoRow).toBeVisible();
    await screen.rerender(picker(false, true));
    await expect.element(scanStatus).not.toBeInTheDocument();
    expect(lemoRow.query()).toBeNull();
    expect(page.getByText(/Refresh to check again/).query()).toBeNull();
    expect(readOnlyHere.elements()).toHaveLength(1);
    await expectUnchangedNeighbours();
    await page
      .getByRole("button", { name: /^lemo-opuscar Skill · Ready here · User-level · Codex/ })
      .click();
    expect(onInsert).toHaveBeenCalledWith("$lemo-opuscar ");
  } finally {
    query.data = cached;
  }
});

it("searches the environment's catalog, routes elsewhere, and keeps disabled entries read-only", async () => {
  const cached = query.data;
  const projectB = ProjectId.make("shorts");
  const onInsert = vi.fn((_text: string) => true);
  try {
    query.data = {
      skills: [],
      mcpServers: [],
      catalog: {
        partial: true,
        unreported: [
          {
            projectId: projectB,
            projectName: "WNT 3D Shorts",
            providerId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
          },
        ],
        entries: [
          {
            kind: "skill",
            id: "skill:claude:/shorts/.claude/skills/wnt-thumb-lab/SKILL.md",
            name: "wnt-thumb-lab",
            description: "Halved It thumb and finger contact lab",
            path: "/shorts/.claude/skills/wnt-thumb-lab/SKILL.md",
            projectId: projectB,
            projectName: "WNT 3D Shorts",
            providerId: ProviderInstanceId.make("claude"),
            providerName: "Claude",
            enabled: true,
            availableHere: false,
            source: "provider",
          },
          {
            kind: "skill",
            id: "skill:claude:/shorts/.claude/skills/wnt-thumb-old/SKILL.md",
            name: "wnt-thumb-old",
            path: "/shorts/.claude/skills/wnt-thumb-old/SKILL.md",
            projectId: projectB,
            projectName: "WNT 3D Shorts",
            providerId: ProviderInstanceId.make("claude"),
            providerName: "Claude",
            enabled: false,
            availableHere: false,
            source: "provider",
          },
          {
            kind: "script",
            id: "script:fixture:render",
            name: "Render thumb",
            projectId: ProjectId.make("fixture"),
            projectName: "Fixture",
            enabled: true,
            availableHere: true,
          },
        ],
      },
    };
    await using screen = await render(
      <WorkspacePromptsPicker
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("fixture")}
        projectName="Fixture"
        cwd="/fixture"
        checkWorkspaceSkills={() => {}}
        provider={ProviderInstanceId.make("codex")}
        providerName="Codex"
        threadId={null}
        scanning={false}
        onInsert={onInsert}
        skills={[]}
      />,
    );
    await screen.getByRole("button", { name: "Workspace prompts" }).click();
    await page.getByRole("textbox").fill("thumb");
    await expect
      .element(page.getByText(/Incomplete, not reported yet: WNT 3D Shorts \(Codex\)/))
      .toBeVisible();
    // Disabled and human-only entries show with no button to insert them.
    await expect.element(page.getByText("wnt-thumb-old")).toBeVisible();
    await expect.element(page.getByText("Render thumb")).toBeVisible();
    expect(page.getByRole("button", { name: /wnt-thumb-old/ }).query()).toBeNull();
    expect(page.getByRole("button", { name: /Render thumb/ }).query()).toBeNull();

    // A failed re-read keeps the last catalog on screen and says so.
    query.reread.error = "Couldn't reach the environment.";
    await page.getByRole("button", { name: "Refresh catalog" }).click();
    await expect
      .element(page.getByText(/Couldn't re-read registered project folders/))
      .toBeVisible();
    await expect.element(page.getByText("wnt-thumb-old")).toBeVisible();
    expect(onInsert).not.toHaveBeenCalled();

    // A second Refresh re-reads through the same input and shows the read as pending.
    query.reread.error = null;
    query.reread.isPending = true;
    await page.getByRole("button", { name: "Refresh catalog" }).click();
    expect(query.reread.refresh).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText(/Re-reading registered project folders/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Refresh catalog" })).toBeDisabled();
    expect(query.rescan).toHaveBeenLastCalledWith({
      environmentId: EnvironmentId.make("local"),
      input: {
        instanceId: ProviderInstanceId.make("codex"),
        cwd: "/fixture",
        fresh: true,
        preservePeerSnapshots: true,
      },
    });
    expect(onInsert).not.toHaveBeenCalled();

    await page.getByRole("textbox").fill("wnt thumb lab");
    await page
      .getByRole("button", { name: /wnt-thumb-lab Skill · Reference · inserts a routing request/ })
      .click();
    expect(onInsert).toHaveBeenCalledWith(
      "Hand this task to a Claude thread in the WNT 3D Shorts project, which has the wnt-thumb-lab skill.",
    );
  } finally {
    query.data = cached;
    query.reread.error = null;
    query.reread.isPending = false;
  }
});
