import { expect, it } from "vite-plus/test";
import { resourceRows, workspacePromptParagraph } from "./workspacePrompts";

it("appends a separate paragraph while preserving existing line endings", () => {
  for (const [before, insertion] of [
    ["", "run"],
    ["draft", "\n\nrun"],
    ["draft\n", "\nrun"],
    ["draft\n\n", "run"],
  ] as const) {
    expect(workspacePromptParagraph(before, "run")).toBe(insertion);
  }
});

it("distinguishes explicit invocations, disabled skills, connections and observed tools", () => {
  const skill = { enabled: true, path: "/skills/shared/SKILL.md" };
  const tool = { name: "t3_thread_list", description: "List threads." };
  const rows = resourceRows(
    [
      { ...skill, name: "deslop", userInvocationOnly: true },
      { ...skill, name: "advisor", userInvocable: false },
      { ...skill, name: "disabled" },
    ],
    {
      skills: [{ name: "Disabled", providers: [], enabled: false, settingsEnabled: false }],
      mcpServers: [
        {
          name: "docs",
          enabled: true,
          settingsEnabled: true,
          definedBy: "settings",
          summary: "transport details",
        },
      ],
      observedT3Tools: [
        { connection: "direct", checkedAt: 1, tools: [tool] },
        { connection: "deferred", checkedAt: 2, tools: [tool] },
      ],
    },
  );
  expect(rows.map((row) => [row.title, row.kind])).toEqual([
    ["deslop", "Skill"],
    ["advisor", "Skill"],
    ["docs", "MCP connection"],
    ["t3_thread_list", "T3 tool"],
  ]);
  expect(rows[0]).toMatchObject({ detail: "You invoke this skill", prompt: "$deslop " });
  expect(rows[1]?.prompt).toContain("Use the advisor skill");
  expect(rows[2]?.detail).toContain("Individual tools unreported");
  expect(JSON.stringify(rows)).not.toContain("transport details");
});

it("groups plugins by the identity any provider reports, keeping unknowns ungrouped", () => {
  const skill = { enabled: true, path: "/skills/x/SKILL.md" };
  const claudeCache = "/home/u/.claude/plugins/cache/claude-plugins-official/superpowers/5.0.0";
  const plugins = (rows: ReturnType<typeof resourceRows>) =>
    rows.filter((row) => row.kind === "Plugin").map(({ id, title, detail }) => [id, title, detail]);
  const claude = { id: "superpowers@claude-plugins-official", name: "superpowers" };

  // Claude: the installed plugin groups its skills; a reserved synced skill stays a plain skill.
  expect(
    plugins(
      resourceRows(
        [
          {
            ...skill,
            name: "superpowers:plan",
            path: `${claudeCache}/skills/plan/SKILL.md`,
            plugin: claude,
          },
          {
            ...skill,
            name: "superpowers:tdd",
            path: `${claudeCache}/skills/tdd/SKILL.md`,
            plugin: claude,
          },
          {
            ...skill,
            name: "anthropic-skills:pdf",
            path: "/home/u/.claude/skills/synced/b/pdf/SKILL.md",
          },
        ],
        null,
      ),
    ),
  ).toEqual([
    [
      "plugin:superpowers@claude-plugins-official",
      "superpowers",
      "superpowers:plan, superpowers:tdd",
    ],
  ]);

  // Codex: reported ids keep same-named plugins from two marketplaces apart; an older server's
  // cache-path layout still groups as before.
  const cache = "/Users/u/.codex/plugins/cache";
  expect(
    plugins(
      resourceRows(
        [
          {
            ...skill,
            name: "superpowers:brainstorm",
            path: `${cache}/openai-curated/superpowers/1.0.0/skills/brainstorm/SKILL.md`,
            plugin: { id: "superpowers@openai-curated", name: "superpowers" },
          },
          {
            ...skill,
            name: "superpowers:plan",
            path: `${cache}/team/superpowers/1.0.0/skills/plan/SKILL.md`,
            plugin: { id: "superpowers@team", name: "superpowers" },
          },
          {
            ...skill,
            name: "figma:inspect",
            path: `${cache}/curated/figma/2.0.0/skills/inspect/SKILL.md`,
          },
        ],
        null,
      ),
    ),
  ).toEqual([
    [
      "plugin:superpowers@openai-curated",
      "superpowers (superpowers@openai-curated)",
      "superpowers:brainstorm",
    ],
    ["plugin:superpowers@team", "superpowers (superpowers@team)", "superpowers:plan"],
    ["/.codex/plugins/cache/curated/figma/2.0.0/skills/", "figma", "figma:inspect"],
  ]);

  // Any other provider with registration metadata, including an id with no separate name.
  const generic = resourceRows(
    [
      {
        ...skill,
        name: "review",
        path: "/opt/agent/plugins/kit/skills/review/SKILL.md",
        plugin: { id: "kit" },
      },
    ],
    null,
  );
  expect(plugins(generic)).toEqual([["plugin:kit", "kit", "review"]]);
  expect(generic.find((row) => row.kind === "Plugin")?.prompt).toBe(
    "Show me how to use kit for this task using its available skills: review.",
  );

  // Negatives: a colon name or arbitrary folder alone, a disabled skill, a skill the inventory
  // disables, and an empty feed produce no plugin rows.
  expect(
    plugins(
      resourceRows(
        [
          {
            ...skill,
            name: "acme:qa",
            path: "/home/u/.claude/plugins/cache/m/acme/1.0.0/skills/qa/SKILL.md",
          },
          { ...skill, name: "tools:fmt", path: "/plugins/tools/skills/fmt/SKILL.md" },
          { ...skill, name: "off:one", enabled: false, plugin: { id: "off@m", name: "off" } },
          { ...skill, name: "Muted", plugin: { id: "muted@m", name: "muted" } },
        ],
        {
          skills: [{ name: "muted", providers: [], enabled: false, settingsEnabled: false }],
          mcpServers: [],
          observedT3Tools: [],
        },
      ),
    ),
  ).toEqual([]);
  expect(resourceRows([], null)).toEqual([]);
});
