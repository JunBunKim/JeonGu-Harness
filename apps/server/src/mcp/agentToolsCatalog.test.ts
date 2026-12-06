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
  resolveSkillSources,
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

  it("keeps provider-declared user-level skills and plugins off the project when no machine list exists", () => {
    const synced = { id: "anthropic-skills@synced", name: "anthropic-skills" };
    const noMachine = buildAgentToolsCatalog({
      settings,
      activeProjectId: alpha,
      threadOverrides: undefined,
      activeCwd: "/work/alpha",
      providers: [
        provider(claude, {
          snapshots: [
            {
              cwd: "/work/alpha",
              skills: [
                skill("deslop", "/home/u/.claude/skills/deslop/SKILL.md", { scope: "user" }),
                skill("muted", "/home/u/.claude/skills/muted/SKILL.md", {
                  scope: "user",
                  enabled: false,
                }),
                skill("anthropic-skills:pdf", "/home/u/.claude/skills/synced/b/pdf/SKILL.md", {
                  scope: "user",
                  plugin: synced,
                }),
                skill("review", "/work/alpha/.claude/skills/review/SKILL.md", { scope: "project" }),
              ],
            },
          ],
        }),
      ],
      pickerProvider: claude,
      projects,
    });
    const at = (name: string) => noMachine.entries.find((entry) => entry.name === name)!;
    expect(at("deslop")).toMatchObject({ enabled: true, availableHere: true });
    expect(at("deslop").projectId).toBeUndefined();
    expect(at("anthropic-skills:pdf").projectId).toBeUndefined();
    const syncedPlugin = noMachine.entries.find(
      (entry) => entry.id === "plugin:claudeAgent:anthropic-skills@synced",
    )!;
    expect(syncedPlugin).toMatchObject({ enabled: true, availableHere: true });
    expect(syncedPlugin.projectId).toBeUndefined();
    // The active report's own switch still holds.
    expect(at("muted")).toMatchObject({ enabled: false, availableHere: false });
    expect(at("muted").projectId).toBeUndefined();
    expect(at("review")).toMatchObject({ projectId: alpha, availableHere: true });
  });

  it("carries a refresh's proved source onto each skill file, and nothing for the rest", () => {
    const shared = "/home/u/.shared-skills/skills/handoff/SKILL.md";
    const withSources = buildAgentToolsCatalog({
      settings,
      activeProjectId: alpha,
      threadOverrides: undefined,
      activeCwd: "/work/alpha",
      providers,
      pickerProvider: claude,
      projects,
      skillSources: new Map([
        ["/home/u/.claude/skills/handoff/SKILL.md", shared],
        ["/home/u/.agents/skills/handoff/SKILL.md", shared],
      ]),
    });
    expect(
      withSources.entries
        .filter((entry) => entry.kind === "skill")
        .map((entry) => [entry.name, entry.providerId, entry.path, entry.sourcePath]),
    ).toEqual([
      ["deploy", claude, "/work/beta/.claude/skills/deploy/SKILL.md", undefined],
      ["handoff", claude, "/home/u/.claude/skills/handoff/SKILL.md", shared],
      ["handoff", codex, "/home/u/.agents/skills/handoff/SKILL.md", shared],
      ["review", claude, "/work/alpha/.claude/skills/review/SKILL.md", undefined],
      ["review", claude, "/work/beta/.claude/skills/review/SKILL.md", undefined],
    ]);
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

describe("resolveSkillSources", () => {
  const head = (name: string, extra = "") =>
    `---\nname: ${name}\ndescription: Shared ${name}\n${extra}---\n`;
  /** The pointer ~/.shared-skills/check.py writes, byte for byte apart from the folder. */
  const sharedPointer = (root: string, name: string, extra = "") => {
    const folder = `${root}/skills/${name}`;
    return `${head(name, extra)}
The text of this skill is kept in the shared skills folder on this PC:

\`${folder}/SKILL.md\`

Read that file now and follow it. Its folder is the skill's folder: resolve \`<skill-dir>\` and every relative path in it against \`${folder}/\`, not against the folder of this file. To change the skill, change that file, not this one (see \`${root}/README.md\`).
`;
  };
  const projectWrapper = (name: string) =>
    `${head(name)}\nRead [.agents/skills/${name}/SKILL.md](../../../.agents/skills/${name}/SKILL.md) at the project root and follow it.\n`;

  it.effect("merges only exact pointers to a file that exists with the same header", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "catalog-sources-" });
      const write = Effect.fnUntraced(function* (relative: string, contents: string) {
        const file = path.join(home, ...relative.split("/"));
        yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        yield* fileSystem.writeFileString(file, contents);
        return file;
      });
      const root = (yield* fileSystem.realPath(home)).replaceAll("\\", "/") + "/.shared-skills";
      const real = (file: string) =>
        fileSystem.realPath(file).pipe(Effect.map((value) => normalizeForTest(value)));

      const target = yield* write(
        ".shared-skills/skills/librosa/SKILL.md",
        `${head("librosa")}\nBody.\n`,
      );
      const claudePointer = yield* write(
        ".claude/skills/librosa/SKILL.md",
        sharedPointer(root, "librosa"),
      );
      const codexPointer = yield* write(
        ".agents/skills/librosa/SKILL.md",
        sharedPointer(root, "librosa"),
      );
      // A copy that says the same but is its own file, and a pointer whose header diverged.
      const copy = yield* write(".cursor/skills/librosa/SKILL.md", `${head("librosa")}\nBody.\n`);
      yield* write(".shared-skills/skills/grill/SKILL.md", `${head("grill")}\nBody.\n`);
      const diverged = yield* write(
        ".claude/skills/grill/SKILL.md",
        sharedPointer(root, "grill", "disable-model-invocation: true\n"),
      );
      const missing = yield* write(".claude/skills/gone/SKILL.md", sharedPointer(root, "gone"));

      // Two projects' wrappers with identical bytes lead to each project's own file.
      const wrappers: string[] = [];
      const canonical: string[] = [];
      for (const project of ["shorts", "instagram"]) {
        wrappers.push(
          yield* write(
            `${project}/.claude/skills/wnt-google/SKILL.md`,
            projectWrapper("wnt-google"),
          ),
        );
        canonical.push(
          yield* write(
            `${project}/.agents/skills/wnt-google/SKILL.md`,
            `${head("wnt-google")}\n${project}\n`,
          ),
        );
      }
      expect(yield* fileSystem.readFileString(wrappers[0]!)).toBe(
        yield* fileSystem.readFileString(wrappers[1]!),
      );

      const resolved = yield* resolveSkillSources([
        claudePointer,
        codexPointer,
        target,
        copy,
        diverged,
        missing,
        ...wrappers,
        ...canonical,
      ]);
      const sourceOf = (file: string) => resolved.sources.get(normalizeForTest(file));
      const shared = yield* real(target);
      expect(sourceOf(claudePointer)).toBe(shared);
      expect(sourceOf(codexPointer)).toBe(shared);
      expect(sourceOf(target)).toBe(shared);
      expect(sourceOf(copy)).toBe(yield* real(copy));
      expect(sourceOf(diverged)).toBe(yield* real(diverged));
      expect(sourceOf(missing)).toBe(yield* real(missing));
      expect(sourceOf(wrappers[0]!)).toBe(yield* real(canonical[0]!));
      expect(sourceOf(wrappers[1]!)).toBe(yield* real(canonical[1]!));
      expect(sourceOf(wrappers[0]!)).not.toBe(sourceOf(wrappers[1]!));
      expect(resolved.partial).toBe(false);
      // Only comparison keys come back: no file text.
      expect(JSON.stringify([...resolved.sources])).not.toContain("Body.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

function normalizeForTest(value: string): string {
  const slashed = value.replaceAll("\\", "/").replace(/\/+$/u, "");
  return /^[a-zA-Z]:\//u.test(slashed) ? slashed.toLowerCase() : slashed;
}
