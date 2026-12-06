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
