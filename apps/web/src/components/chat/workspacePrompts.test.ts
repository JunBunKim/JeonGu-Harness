import {
  ProjectId,
  ProviderInstanceId,
  type AgentToolsCatalogEntry,
  type AgentToolsList,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { mSource as m } from "gt-react";
import {
  findWorkspaceStarters,
  matchesSearch,
  resourceRows,
  workspacePromptParagraph,
} from "./workspacePrompts";

it("offers the eight approved starters in order and none of the retired ones", () => {
  expect(findWorkspaceStarters("").map((row) => m(row.title))).toEqual([
    "Resume this thread",
    "Test it and show me proof",
    "Check or add a skill or tool",
    "Settle this thread",
    "Cross-check this",
    "Explain that plainly",
    "Are we using the right tools?",
    "Is this worth it?",
  ]);
  const everything = findWorkspaceStarters("")
    .map((row) => [m(row.title), m(row.detail), row.prompt].join(" "))
    .join(" ");
  for (const retired of [
    "Fix what broke",
    "Hand off this task to a fresh thread",
    "Use existing tools and prior work",
    "Plan a file reorganization",
  ]) {
    expect(everything).not.toContain(retired);
  }
});

it("finds each starter by the owner's own words", () => {
  const rows = findWorkspaceStarters("");
  for (const [query, index] of [
    ["continue", 0],
    ["retry", 0],
    ["pick up where this stopped", 0],
    ["test it", 1],
    ["check it from gemini too", 1],
    ["did we not already install", 2],
    ["settle this thread", 3],
    ["are we all done", 3],
    ["cross review this with codex astra at ultra", 4],
    ["im confused", 5],
    ["what is proposed then", 5],
    ["why just pstack", 6],
    ["skill not available everywhere", 6],
    ["is it useful or not?", 7],
    ["are these rounds even useful", 7],
  ] as const) {
    expect([query, findWorkspaceStarters(query)[0]]).toEqual([query, rows[index]]);
  }
});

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

// ── Environment-wide catalog ─────────────────────────────────────────

type Entry = AgentToolsCatalogEntry;
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
const here = { projectId: projectA, provider: codex };
const entry = (fields: Partial<Entry> & Pick<Entry, "kind" | "id" | "name">): Entry => ({
  enabled: true,
  availableHere: false,
  ...fields,
});
const listWith = (entries: Entry[], partial = false): AgentToolsList => ({
  skills: [],
  mcpServers: [],
  catalog: { entries, partial },
});
const view = (rows: ReturnType<typeof resourceRows>) =>
  rows.map((row) => [row.title, row.kind, row.route]);

it("matches a hyphenated skill name without matching unrelated fragments in descriptions", () => {
  expect(matchesSearch("xp-d-new", "xp-d-new-manual")).toBe(true);
  expect(matchesSearch("xp-d-new", "Export documents to a new location")).toBe(false);
});

it("finds a skill by its composer invocation", () => {
  expect(matchesSearch("$improve", "Skill improve")).toBe(true);
  expect(matchesSearch("/improve", "Skill improve")).toBe(true);
  expect(matchesSearch("$improve", "Skill handoff")).toBe(false);
});

it("ignores question and exclamation marks the way people type them", () => {
  expect(matchesSearch("is it useful or not?", "is it useful or not")).toBe(true);
  expect(matchesSearch("why?", "why just pstack")).toBe(true);
  expect(matchesSearch("fix it!", "fix it from the start")).toBe(true);
  expect(matchesSearch("worth it?!", "Is this worth it?")).toBe(true);
  // Stripping punctuation leaves the words themselves strict.
  expect(matchesSearch("why?", "what broke")).toBe(false);
  expect(matchesSearch("?", "anything")).toBe(true);
});

it("keeps the legacy rows unchanged when an older server sends no catalog", () => {
  const skills = [{ name: "deslop", path: "/s/deslop/SKILL.md", enabled: true }];
  const legacy = resourceRows(skills, { skills: [], mcpServers: [] });
  expect(resourceRows(skills, { skills: [], mcpServers: [] }, undefined, here)).toEqual(legacy);
  expect(legacy[0]).toMatchObject({ route: "direct", origin: "", prompt: "$deslop " });
});

it("runs only what the selected provider loads here and routes the rest by plain words", () => {
  const userSkill = "C:\\Users\\u\\.claude\\skills\\librosa\\SKILL.md";
  const thumbLab = "C:/work/shorts/.claude/skills/wnt-thumb-lab/SKILL.md";
  const rows = resourceRows(
    [{ name: "librosa", path: "C:/Users/u/.claude/skills/librosa/SKILL.md", enabled: true }],
    listWith([
      // The same file reported by two providers is one source with both labels.
      entry({
        kind: "skill",
        id: `skill:codex:${userSkill}`,
        name: "librosa",
        description: "Audio and beat detection",
        path: userSkill,
        providerId: codex,
        providerName: "Codex",
        availableHere: true,
      }),
      entry({
        kind: "skill",
        id: `skill:claude:${userSkill}`,
        name: "librosa",
        path: userSkill,
        providerId: claude,
        providerName: "Claude",
      }),
      entry({
        kind: "skill",
        id: `skill:claude:${thumbLab}`,
        name: "wnt-thumb-lab",
        description: "Halved It thumb and finger contact lab",
        path: thumbLab,
        projectId: projectB,
        projectName: "WNT 3D Shorts",
        providerId: claude,
        providerName: "Claude",
      }),
      entry({
        kind: "skill",
        id: "skill:local:/work/desk/.agents/skills/grill-with-docs/SKILL.md",
        name: "grill-with-docs",
        path: "/work/desk/.agents/skills/grill-with-docs/SKILL.md",
        projectId: projectB,
        projectName: "WNT 3D Shorts",
        source: "local-scan",
      }),
    ]),
    undefined,
    here,
  );
  expect(view(rows)).toEqual([
    ["librosa", "Skill", "direct"],
    ["wnt-thumb-lab", "Skill", "routed"],
    ["grill-with-docs", "Skill", "read-only"],
  ]);
  expect(rows[0]).toMatchObject({ prompt: "$librosa ", origin: "User-level · Codex, Claude" });
  expect(rows[1]?.origin).toBe("WNT 3D Shorts · Claude");
  expect(rows[1]?.prompt).toBe(
    "Hand this task to a Claude thread in the WNT 3D Shorts project, which has the wnt-thumb-lab skill.",
  );
  expect(rows[2]?.prompt).toBeUndefined();
  expect(rows[2]?.detail).toContain("no provider has confirmed it loads");
  // Paths stay keys: nothing shown or inserted points an agent at a skill file.
  expect(JSON.stringify(rows.map(({ id: _id, ...shown }) => shown))).not.toMatch(
    /SKILL\.md|\.claude/u,
  );
  for (const [search, title] of [
    ["librosa", "librosa"],
    ["WNT Thumb Lab", "wnt-thumb-lab"],
    ["wnt-thumb lab", "wnt-thumb-lab"],
    ["thumblab", "wnt-thumb-lab"],
    ["grill with docs", "grill-with-docs"],
  ] as const) {
    expect(rows.filter((row) => matchesSearch(search, row.terms)).map((row) => row.title)).toEqual([
      title,
    ]);
  }
});

it("shows disabled, agent-only, user-only and stale entries without a way around them", () => {
  const rows = resourceRows(
    [
      { name: "advisor", path: "/u/advisor/SKILL.md", enabled: true, userInvocable: false },
      { name: "muted", path: "/u/muted/SKILL.md", enabled: true },
    ],
    listWith([
      entry({
        kind: "skill",
        id: "skill:codex:/u/advisor/SKILL.md",
        name: "advisor",
        path: "/u/advisor/SKILL.md",
        providerId: codex,
        availableHere: true,
        userInvocable: false,
      }),
      // The catalog switch wins over a live list that still shows the skill.
      entry({
        kind: "skill",
        id: "skill:codex:/u/muted/SKILL.md",
        name: "muted",
        path: "/u/muted/SKILL.md",
        providerId: codex,
        enabled: false,
      }),
      // Reported here earlier, gone from the live list now.
      entry({
        kind: "skill",
        id: "skill:codex:/u/gone/SKILL.md",
        name: "gone",
        path: "/u/gone/SKILL.md",
        providerId: codex,
        availableHere: true,
      }),
      entry({
        kind: "skill",
        id: "skill:claude:/b/deslop/SKILL.md",
        name: "deslop",
        path: "/b/deslop/SKILL.md",
        projectId: projectB,
        projectName: "Beta",
        providerId: claude,
        providerName: "Claude",
        userInvocationOnly: true,
      }),
      entry({
        kind: "connection",
        id: "connection:project:project-b:docs",
        name: "docs",
        projectId: projectB,
        projectName: "Beta",
        enabled: false,
      }),
    ]),
    undefined,
    here,
  );
  expect(view(rows)).toEqual([
    ["advisor", "Skill", "direct"],
    ["deslop", "Skill", "read-only"],
    ["gone", "Skill", "read-only"],
    ["muted", "Skill", "read-only"],
    ["docs", "MCP connection", "read-only"],
  ]);
  expect(rows[0]?.prompt).toBe("Use the advisor skill for this task. ");
  expect(rows.slice(1).every((row) => row.prompt === undefined)).toBe(true);
  expect(rows.find((row) => row.title === "muted")?.detail).toContain("Disabled");
  expect(rows.find((row) => row.title === "gone")?.detail).toContain("Refresh to check again");
  expect(rows.find((row) => row.title === "deslop")?.detail).toContain("Invoke it yourself");
});

it("checks this provider's unconfirmed skills during a workspace scan and changes nothing else", () => {
  const inventory = listWith([
    entry({
      kind: "skill",
      id: "skill:codex:/u/librosa/SKILL.md",
      name: "librosa",
      path: "/u/librosa/SKILL.md",
      providerId: codex,
    }),
    // Enabled for this provider, not on the live list yet: the scan may still report it.
    entry({
      kind: "skill",
      id: "skill:codex:/u/lemo/SKILL.md",
      name: "lemo",
      description: "Lemo films",
      path: "/u/lemo/SKILL.md",
      providerId: codex,
      providerName: "Codex",
      availableHere: true,
    }),
    entry({
      kind: "skill",
      id: "skill:codex:/a/.agents/skills/kit/SKILL.md",
      name: "kit",
      path: "/a/.agents/skills/kit/SKILL.md",
      projectId: projectA,
      projectName: "Alpha",
      providerId: codex,
      providerName: "Codex",
      userInvocable: false,
    }),
    entry({
      kind: "skill",
      id: "skill:codex:/u/muted/SKILL.md",
      name: "muted",
      path: "/u/muted/SKILL.md",
      providerId: codex,
      enabled: false,
    }),
    entry({
      kind: "skill",
      id: "skill:codex:/u/mine/SKILL.md",
      name: "mine",
      path: "/u/mine/SKILL.md",
      providerId: codex,
      userInvocationOnly: true,
    }),
    entry({
      kind: "skill",
      id: "skill:claude:/u/elsewhere/SKILL.md",
      name: "elsewhere",
      path: "/u/elsewhere/SKILL.md",
      providerId: claude,
      providerName: "Claude",
    }),
    entry({
      kind: "skill",
      id: "skill:codex:/b/beta/SKILL.md",
      name: "beta",
      path: "/b/beta/SKILL.md",
      projectId: projectB,
      projectName: "Beta",
      providerId: codex,
    }),
    entry({
      kind: "skill",
      id: "skill:local:/a/.agents/skills/scanned/SKILL.md",
      name: "scanned",
      path: "/a/.agents/skills/scanned/SKILL.md",
      projectId: projectA,
      projectName: "Alpha",
      source: "local-scan",
    }),
    entry({ kind: "plugin", id: "plugin:codex:gone@team", name: "gone", providerId: codex }),
  ]);
  const live = [{ name: "librosa", path: "/u/librosa/SKILL.md", enabled: true }];
  const after = resourceRows(live, inventory, undefined, here);
  const during = resourceRows(live, inventory, undefined, { ...here, scanning: true });
  const outsideChecking = (rows: typeof after) =>
    view(rows.filter((row) => row.title !== "lemo" && row.title !== "kit"));

  expect(view(during)).toEqual([
    ["librosa", "Skill", "direct"],
    ["kit", "Skill", "checking"],
    ["lemo", "Skill", "checking"],
    ["elsewhere", "Skill", "routed"],
    ["beta", "Skill", "routed"],
    ["mine", "Skill", "read-only"],
    ["muted", "Skill", "read-only"],
    ["scanned", "Skill", "read-only"],
    ["gone", "Plugin", "read-only"],
  ]);
  const checking = during.filter((row) => row.route === "checking");
  expect(checking.every((row) => row.prompt === undefined)).toBe(true);
  // No stale or missing hint while the scan can still confirm it.
  expect(checking.map((row) => row.detail)).toEqual(["Agent invocation", "Lemo films"]);
  expect(checking.map((row) => row.origin)).toEqual(["Alpha · Codex", "User-level · Codex"]);

  // Once the scan ends, the same entries are references with the refresh hint again.
  expect(after.map((row) => row.route)).not.toContain("checking");
  expect(after.find((row) => row.title === "lemo")).toMatchObject({ route: "read-only" });
  expect(after.find((row) => row.title === "lemo")?.detail).toContain("Refresh to check again");
  expect(outsideChecking(during)).toEqual(outsideChecking(after));
  expect(
    during.filter((row) => row.route !== "checking").map(({ detail, prompt }) => [detail, prompt]),
  ).toEqual(
    after
      .filter((row) => row.title !== "lemo" && row.title !== "kit")
      .map(({ detail, prompt }) => [detail, prompt]),
  );
});

it("keeps same-named entries from different sources apart and never runs a project script", () => {
  const plugin = { id: "kit@team", name: "kit" };
  const rows = resourceRows(
    [{ name: "kit:review", path: "/p/kit/skills/review/SKILL.md", enabled: true, plugin }],
    listWith([
      entry({
        kind: "plugin",
        id: "plugin:codex:kit@team",
        name: "kit",
        providerId: codex,
        providerName: "Codex",
        enabled: true,
        availableHere: true,
      }),
      entry({
        kind: "plugin",
        id: "plugin:claude:kit@team",
        name: "kit",
        providerId: claude,
        providerName: "Claude",
      }),
      // A hook-only plugin brings no skills but is loaded here.
      entry({
        kind: "plugin",
        id: "plugin:codex:guard@team",
        name: "guard",
        providerId: codex,
        providerName: "Codex",
        availableHere: true,
      }),
      entry({
        kind: "script",
        id: "script:project-a:test",
        name: "Run tests",
        projectId: projectA,
        projectName: "Alpha",
        availableHere: true,
      }),
    ]),
    undefined,
    here,
  );
  expect(view(rows)).toEqual([
    ["kit:review", "Skill", "direct"],
    ["kit (Codex)", "Plugin", "direct"],
    ["guard", "Plugin", "direct"],
    ["kit (Claude)", "Plugin", "routed"],
    ["Run tests", "Project script", "read-only"],
  ]);
  expect(rows.filter((row) => row.kind === "Plugin" && row.route === "direct")).toHaveLength(2);
  expect(rows[2]?.prompt).toBe("Check what the guard plugin adds to this session for this task.");
  expect(rows[3]?.prompt).toBe(
    "Hand this task to a Claude thread in this project, which has the kit plugin.",
  );
  expect(rows[4]?.prompt).toBeUndefined();
  expect(rows[4]?.origin).toBe("Alpha");
  expect(rows[4]?.detail).toContain("Run it yourself");
});

it("gives each of two projects its own direct row and routes to the other", () => {
  const skillIn = (projectId: ProjectId, projectName: string, active: boolean): Entry =>
    entry({
      kind: "skill",
      id: `skill:codex:/${projectName}/review/SKILL.md`,
      name: "review",
      path: `/${projectName}/review/SKILL.md`,
      projectId,
      projectName,
      providerId: codex,
      providerName: "Codex",
      availableHere: active,
    });
  for (const [active, other] of [
    [
      { id: projectA, name: "Alpha" },
      { id: projectB, name: "Beta" },
    ],
    [
      { id: projectB, name: "Beta" },
      { id: projectA, name: "Alpha" },
    ],
  ] as const) {
    const rows = resourceRows(
      [{ name: "review", path: `/${active.name}/review/SKILL.md`, enabled: true }],
      listWith([
        skillIn(projectA, "Alpha", active.id === projectA),
        skillIn(projectB, "Beta", active.id === projectB),
      ]),
      undefined,
      { projectId: active.id, provider: codex },
    );
    expect(view(rows)).toEqual([
      [`review (${active.name})`, "Skill", "direct"],
      [`review (${other.name})`, "Skill", "routed"],
    ]);
    expect(rows[1]?.prompt).toContain(`in the ${other.name} project`);
  }
});

// ── Proved aliases of one canonical skill ────────────────────────────

it("shows proved aliases of one shared skill as one choice with each provider's label", () => {
  const shared = "c:/users/u/.shared-skills/skills/librosa/skill.md";
  const claude2 = ProviderInstanceId.make("claude2");
  const antigravity = ProviderInstanceId.make("antigravity");
  const pointer = (
    providerId: ProviderInstanceId,
    providerName: string,
    path: string,
    sourcePath = shared,
  ): Entry =>
    entry({
      kind: "skill",
      id: `skill:${providerId}:${path}`,
      name: "librosa",
      description: "Audio and beat detection",
      path,
      sourcePath,
      providerId,
      providerName,
      availableHere: providerId === codex,
    });
  const live = "C:/Users/u/.agents/skills/librosa/SKILL.md";
  const rows = resourceRows(
    [{ name: "librosa", path: live, enabled: true }],
    listWith([
      pointer(claude, "Claude", "C:/Users/u/.claude/skills/librosa/SKILL.md"),
      pointer(claude2, "Claude 2", "C:/Users/u/.claude-account2/skills/librosa/SKILL.md"),
      pointer(codex, "Codex", live),
      pointer(antigravity, "Antigravity", "C:/Users/u/.shared-skills/skills/librosa/SKILL.md"),
    ]),
    undefined,
    here,
  );
  expect(view(rows)).toEqual([["librosa", "Skill", "direct"]]);
  // The live row keeps its own file and invocation; the labels come from every alias.
  expect(rows[0]).toMatchObject({
    id: live,
    prompt: "$librosa ",
    origin: "User-level · Codex, Claude, Claude 2, Antigravity",
  });
});

it("keeps a shared skill's aliases apart when their invocation switches differ", () => {
  const shared = "/home/u/.shared-skills/skills/grill-with-docs/SKILL.md";
  const alias = (providerId: ProviderInstanceId, providerName: string, extra: Partial<Entry>) =>
    entry({
      kind: "skill",
      id: `skill:${providerId}:grill-with-docs`,
      name: "grill-with-docs",
      path: `/home/u/.${providerName.toLowerCase()}/skills/grill-with-docs/SKILL.md`,
      sourcePath: shared,
      providerId,
      providerName,
      ...extra,
    });
  const rows = resourceRows(
    [],
    listWith([alias(claude, "Claude", { userInvocationOnly: true }), alias(codex, "Codex", {})]),
    undefined,
    here,
  );
  expect(rows.filter((row) => row.title.startsWith("grill-with-docs"))).toHaveLength(2);
});

it("keeps identical project wrappers apart when they lead to different projects' files", () => {
  const projectFiles = (projectId: ProjectId, projectName: string, root: string): Entry[] => [
    entry({
      kind: "skill",
      id: `skill:claude:${root}/.claude/skills/wnt-google/SKILL.md`,
      name: "wnt-google",
      path: `${root}/.claude/skills/wnt-google/SKILL.md`,
      sourcePath: `${root}/.agents/skills/wnt-google/SKILL.md`,
      projectId,
      projectName,
      providerId: claude,
      providerName: "Claude",
    }),
    entry({
      kind: "skill",
      id: `skill:codex:${root}/.agents/skills/wnt-google/SKILL.md`,
      name: "wnt-google",
      path: `${root}/.agents/skills/wnt-google/SKILL.md`,
      sourcePath: `${root}/.agents/skills/wnt-google/SKILL.md`,
      projectId,
      projectName,
      providerId: codex,
      providerName: "Codex",
      availableHere: projectId === projectA,
    }),
  ];
  const rows = resourceRows(
    [
      {
        name: "wnt-google",
        path: "/work/shorts/.agents/skills/wnt-google/SKILL.md",
        enabled: true,
      },
    ],
    listWith([
      ...projectFiles(projectA, "WNT 3D Shorts", "/work/shorts"),
      ...projectFiles(projectB, "WNT Instagram", "/work/instagram"),
    ]),
    undefined,
    here,
  );
  expect(view(rows)).toEqual([
    ["wnt-google (WNT 3D Shorts)", "Skill", "direct"],
    ["wnt-google (WNT Instagram)", "Skill", "routed"],
  ]);
  expect(rows.map((row) => row.origin)).toEqual([
    "WNT 3D Shorts · Codex, Claude",
    // The selected provider's label leads.
    "WNT Instagram · Codex, Claude",
  ]);
});

it("keeps files with no proved source apart, comparing POSIX paths by case", () => {
  const file = (path: string, providerId: ProviderInstanceId): Entry =>
    entry({ kind: "skill", id: `skill:${providerId}:${path}`, name: "x", path, providerId });
  const rows = resourceRows(
    [],
    listWith([
      file("/home/u/Skills/x/SKILL.md", claude),
      file("/home/u/skills/x/SKILL.md", claude),
      // Windows paths still compare without case or separator differences.
      file(String.raw`C:\Users\U\x\SKILL.md`, claude),
      file("c:/users/u/x/SKILL.md", codex),
      // Same name, different files and no proof they are one: still two rows.
      file("/home/u/.agents/skills/x/SKILL.md", codex),
    ]),
    undefined,
    here,
  );
  expect(rows.filter((row) => row.kind === "Skill")).toHaveLength(4);
});
