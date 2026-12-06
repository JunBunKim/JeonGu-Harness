import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AgentToolsList,
  AgentToolsListInput,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import {
  buildAgentToolsCatalog,
  type CatalogProject,
  parseSkillHeader,
  scanProjectSkillHeaders,
} from "./agentToolsCatalog.ts";

const encodeList = Schema.encodeSync(AgentToolsList);
const decodeList = Schema.decodeSync(AgentToolsList);
const decodeListInput = Schema.decodeSync(AgentToolsListInput);

const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const projects: CatalogProject[] = [
  { id: alpha, name: "Alpha", workspaceRoot: "/work/alpha", scripts: [{ id: "dev", name: "Dev" }] },
  { id: beta, name: "Beta", workspaceRoot: "/work/beta", scripts: [{ id: "test", name: "Test" }] },
];

const skill = (name: string, path: string, extra: Record<string, unknown> = {}) => ({
  name,
  path,
  enabled: true,
  ...extra,
});

function provider(
  instanceId: ProviderInstanceId,
  fields: {
    skills?: ReturnType<typeof skill>[];
    plugins?: { id: string; name?: string; enabled: boolean }[];
    snapshots?: {
      cwd: string;
      skills: ReturnType<typeof skill>[];
      plugins?: { id: string; name?: string; enabled: boolean }[];
    }[];
    enabled?: boolean;
  },
): ServerProvider {
  return {
    instanceId,
    displayName: instanceId === claude ? "Claude" : "Codex",
    enabled: fields.enabled ?? true,
    skills: fields.skills ?? [],
    ...(fields.plugins === undefined ? {} : { plugins: fields.plugins }),
    workspaceSnapshots: (fields.snapshots ?? []).map((snapshot) => ({
      checkedAt: "2026-12-06T00:00:00.000Z",
      slashCommands: [],
      ...snapshot,
    })),
  } as unknown as ServerProvider;
}

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    docs: {
      enabled: true,
      transport: {
        type: "http",
        url: "https://secret.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer s3cret", sensitive: true }],
      },
    },
  },
  disabledSkills: [],
  projectSettingsOverrides: {
    [beta]: {
      disabledSkills: { review: true },
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: ["--token=abc"], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

const byId = (entries: ReadonlyArray<{ id: string }>, id: string) =>
  entries.find((entry) => entry.id === id);

describe("buildAgentToolsCatalog", () => {
  const providers = [
    provider(claude, {
      skills: [skill("handoff", "/home/u/.claude/skills/handoff/SKILL.md")],
      plugins: [
        { id: "hooks-only@market", name: "hooks-only", enabled: true },
        { id: "off@market", name: "off", enabled: false },
      ],
      snapshots: [
        {
          cwd: "/work/alpha",
          skills: [
            skill("handoff", "/home/u/.claude/skills/handoff/SKILL.md"),
            skill("review", "/work/alpha/.claude/skills/review/SKILL.md", {
              userInvocable: false,
            }),
          ],
        },
        {
          cwd: "/work/beta",
          skills: [
            skill("handoff", "/home/u/.claude/skills/handoff/SKILL.md"),
            skill("review", "/work/beta/.claude/skills/review/SKILL.md"),
            skill("deploy", "/work/beta/.claude/skills/deploy/SKILL.md", {
              userInvocationOnly: true,
            }),
          ],
        },
      ],
    }),
    // Codex has seen only alpha: beta is a never-opened project for it.
    provider(codex, {
      skills: [skill("handoff", "/home/u/.agents/skills/handoff/SKILL.md")],
      snapshots: [{ cwd: "/work/alpha", skills: [] }],
    }),
  ];
  const catalog = buildAgentToolsCatalog({
    settings,
    activeProjectId: alpha,
    threadOverrides: { skills: { handoff: false } },
    activeCwd: "/work/alpha",
    providers,
    pickerProvider: claude,
    projects,
  });

  it("keeps distinct same-named project skills apart and lists another project's as reference only", () => {
    const reviews = catalog.entries.filter((entry) => entry.name === "review");
    expect(reviews.map((entry) => [entry.projectName, entry.availableHere, entry.enabled])).toEqual(
      [
        ["Alpha", true, true],
        // Beta switches `review` off for itself; that never touches Alpha's file.
        ["Beta", false, false],
      ],
    );
    expect(reviews[0]!.userInvocable).toBe(false);
    const deploy = catalog.entries.find((entry) => entry.name === "deploy")!;
    expect(deploy).toMatchObject({
      projectId: beta,
      availableHere: false,
      userInvocationOnly: true,
    });
  });

  it("lists one user-level row per provider file, with the thread's switch applied", () => {
    const handoffs = catalog.entries.filter((entry) => entry.name === "handoff");
    expect(handoffs.map((entry) => [entry.providerId, entry.projectId, entry.enabled])).toEqual([
      [claude, undefined, false],
      [codex, undefined, false],
    ]);
    expect(handoffs.every((entry) => !entry.availableHere)).toBe(true);
  });

  it("lists installed plugins without skills and keeps provider-disabled ones off", () => {
    expect(byId(catalog.entries, "plugin:claudeAgent:hooks-only@market")).toMatchObject({
      name: "hooks-only",
      enabled: true,
      availableHere: true,
    });
    expect(byId(catalog.entries, "plugin:claudeAgent:off@market")).toMatchObject({
      enabled: false,
      availableHere: false,
    });
  });

  it("names connections and script labels without their commands, URLs or headers", () => {
    expect(byId(catalog.entries, "connection:settings:docs")).toMatchObject({
      enabled: true,
      availableHere: true,
    });
    expect(byId(catalog.entries, `connection:project:${beta}:tracker`)).toMatchObject({
      projectName: "Beta",
      availableHere: false,
    });
    expect(
      catalog.entries
        .filter((entry) => entry.kind === "script")
        .map((entry) => [entry.name, entry.availableHere]),
    ).toEqual([
      ["Dev", true],
      ["Test", false],
    ]);
    const wire = JSON.stringify(catalog);
    for (const secret of ["secret.example.com", "Bearer", "tracker-mcp", "--token", "s3cret"])
      expect(wire).not.toContain(secret);
  });

  it("says which project and provider pairs are unreported", () => {
    expect(catalog.partial).toBe(true);
    expect(catalog.unreported).toEqual([
      { projectId: beta, projectName: "Beta", providerId: codex, providerName: "Codex" },
    ]);
  });

  it("makes nothing available for a provider the composer did not select", () => {
    const forCodex = buildAgentToolsCatalog({
      settings,
      activeProjectId: alpha,
      threadOverrides: undefined,
      activeCwd: "/work/alpha",
      providers,
      pickerProvider: codex,
      projects,
    });
    const here = forCodex.entries.filter(
      (entry) => entry.availableHere && entry.providerId !== undefined,
    );
    expect(here.every((entry) => entry.providerId === codex)).toBe(true);
    // Codex's alpha report lists no skills, so its machine skill is not loaded there.
    expect(here).toEqual([]);
  });

  it("never lets a thread switch turn on a skill the provider has off", () => {
    const off = buildAgentToolsCatalog({
      settings,
      activeProjectId: alpha,
      threadOverrides: { skills: { gated: true } },
      activeCwd: "/work/alpha",
      providers: [
        provider(claude, {
          plugins: [],
          snapshots: [
            {
              cwd: "/work/alpha",
              skills: [
                skill("gated", "/work/alpha/.claude/skills/gated/SKILL.md", { enabled: false }),
              ],
            },
          ],
        }),
      ],
      pickerProvider: claude,
      projects: [projects[0]!],
    });
    expect(off.entries.find((entry) => entry.name === "gated")).toMatchObject({
      enabled: false,
      availableHere: false,
    });
    expect(off.partial).toBe(false);
  });

  it("adds local SKILL.md reads only for files no provider reported, as unconfirmed rows", () => {
    const withScan = buildAgentToolsCatalog({
      settings,
      activeProjectId: alpha,
      threadOverrides: undefined,
      activeCwd: "/work/alpha",
      providers,
      pickerProvider: claude,
      projects,
      localScans: new Map([
        [
          beta,
          [
            { name: "review", path: "/work/beta/.claude/skills/review/SKILL.md" },
            { name: "ship", path: "/work/beta/.agents/skills/ship/SKILL.md" },
          ],
        ],
      ]),
    });
    const local = withScan.entries.filter((entry) => entry.source === "local-scan");
    expect(local.map((entry) => [entry.name, entry.projectName, entry.availableHere])).toEqual([
      ["ship", "Beta", false],
    ]);
  });

  it("ignores reports for folders that are not registered projects", () => {
    const stray = buildAgentToolsCatalog({
      settings: DEFAULT_SERVER_SETTINGS,
      activeProjectId: null,
      threadOverrides: undefined,
      providers: [
        provider(claude, {
          plugins: [],
          snapshots: [
            { cwd: "/elsewhere", skills: [skill("x", "/elsewhere/.claude/skills/x/SKILL.md")] },
          ],
        }),
      ],
      projects: [],
    });
    expect(stray.entries.filter((entry) => entry.kind === "skill")).toEqual([]);
  });

  it("round-trips through the list schema, and older inputs and lists still decode", () => {
    const encoded = encodeList({ mcpServers: [], skills: [], catalog });
    expect(decodeList(encoded).catalog?.entries.length).toBe(catalog.entries.length);
    expect(decodeList({ mcpServers: [], skills: [] }).catalog).toBe(undefined);
    expect(decodeListInput({ pickerProvider: "codex" })).toEqual({
      pickerProvider: "codex",
    });
  });
});

describe("scanProjectSkillHeaders", () => {
  it.effect("reads only SKILL.md headers in the project's own skill folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "catalog-scan-" });
      const write = Effect.fnUntraced(function* (relative: string, contents: string) {
        const file = path.join(root, ...relative.split("/"));
        yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        yield* fileSystem.writeFileString(file, contents);
      });
      yield* write(
        ".claude/skills/review/SKILL.md",
        '---\nname: review\ndescription: "Check a diff"\n---\nbody',
      );
      yield* write(".agents/skills/ship/SKILL.md", "no header");
      for (const family of ["codex", "cursor", "gemini", "agent"]) {
        yield* write(`.${family}/skills/${family}-local/SKILL.md`, "no header");
      }
      yield* write("docs/skills/elsewhere/SKILL.md", "---\nname: elsewhere\n---\n");
      const found = yield* scanProjectSkillHeaders(root);
      expect(found.partial).toBe(false);
      expect(found.skills.map(({ name, description }) => ({ name, description }))).toEqual([
        { name: "review", description: "Check a diff" },
        { name: "ship", description: undefined },
        { name: "codex-local", description: undefined },
        { name: "cursor-local", description: undefined },
        { name: "gemini-local", description: undefined },
        { name: "agent-local", description: undefined },
      ]);
      const redirectedPaths = new Set([
        path.join(root, ".agents", "skills"),
        path.join(root, ".claude", "skills", "review", "SKILL.md"),
      ]);
      const withRedirects = yield* scanProjectSkillHeaders(root).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          realPath: (name) =>
            redirectedPaths.has(name)
              ? Effect.succeed(path.dirname(root))
              : fileSystem.realPath(name),
        }),
      );
      expect(withRedirects.partial).toBe(true);
      expect(withRedirects.skills.map((skill) => skill.name)).toEqual([
        "codex-local",
        "cursor-local",
        "gemini-local",
        "agent-local",
      ]);
      yield* write(".agents/skills/large/SKILL.md", "x".repeat(65537));
      const limited = yield* scanProjectSkillHeaders(root);
      expect(limited.partial).toBe(true);
      expect(limited.skills.map((skill) => skill.name)).not.toContain("large");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("parses name and description and ignores block scalars", () => {
    expect(parseSkillHeader("---\nname: 'a'\ndescription: >\n  long\n---\n")).toEqual({
      name: "a",
    });
  });
});
