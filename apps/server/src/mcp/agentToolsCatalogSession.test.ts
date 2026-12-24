import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ObservedT3ToolList } from "@t3tools/contracts/agentTools";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeAgentToolsCatalogSession } from "./agentToolsCatalogSession.ts";

const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const thread = ThreadId.make("thread-1");

const shell = (id: ProjectId, workspaceRoot: string, archivedAt: string | null = null) => ({
  id,
  title: id === alpha ? "Alpha" : "Beta",
  workspaceRoot,
  archivedAt,
  scripts: [{ id: "dev", name: "Dev", command: "secret-command --token=abc" }],
});

const provider = (instanceId: ProviderInstanceId): ServerProvider =>
  ({
    instanceId,
    displayName: instanceId === claude ? "Claude" : "Codex",
    enabled: true,
    skills: [],
    workspaceSnapshots: [],
  }) as unknown as ServerProvider;

const listing = (cwd?: string) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, disabledSkills: [] },
  projectId: alpha,
  overrides: undefined,
  providers: [provider(claude), provider(codex)],
  cwd,
});

const observed: ReadonlyArray<ObservedT3ToolList> = [
  { server: "t3-code", tools: [] } as unknown as ObservedT3ToolList,
];

const writeSkill = Effect.fnUntraced(function* (root: string, name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, ".claude", "skills", name);
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: Local ${name}.\n---\n`,
  );
});

describe("makeAgentToolsCatalogSession", () => {
  it.effect("lists the thread's tools without a catalog unless asked across projects", () =>
    Effect.gen(function* () {
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.die("not read for a single-project listing"),
      });
      const listed = yield* session.list({}, undefined, listing());
      expect(listed.catalog).toBeUndefined();
      expect(listed.observedT3Tools).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads SKILL.md headers only on refresh and keeps them for later reads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "catalog-session-" });
      yield* writeSkill(root, "local-review");
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.succeed([shell(alpha, root)]),
      });
      const names = (list: { catalog?: { entries: ReadonlyArray<{ name: string }> } }) =>
        (list.catalog?.entries ?? []).map((entry) => entry.name);

      const before = yield* session.list({ acrossProjects: true }, undefined, listing(root));
      expect(names(before)).not.toContain("local-review");

      const refreshed = yield* session.list(
        { acrossProjects: true, refresh: true },
        undefined,
        listing(root),
      );
      expect(names(refreshed)).toContain("local-review");

      // A later read without refresh reuses the session's last scan.
      const cached = yield* session.list({ acrossProjects: true }, undefined, listing(root));
      expect(names(cached)).toContain("local-review");
      // Script labels only: a command never leaves the server.
      expect(JSON.stringify(cached.catalog)).not.toContain("secret-command");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops a scan when its project's root moves or the project goes away", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "catalog-session-" });
      const moved = yield* fileSystem.makeTempDirectoryScoped({ prefix: "catalog-session-" });
      yield* writeSkill(root, "local-review");
      let shells = [shell(alpha, root)];
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.sync(() => shells),
      });
      const names = (list: { catalog?: { entries: ReadonlyArray<{ name: string }> } }) =>
        (list.catalog?.entries ?? []).map((entry) => entry.name);
      yield* session.list({ acrossProjects: true, refresh: true }, undefined, listing(root));

      shells = [shell(alpha, moved)];
      expect(names(yield* session.list({ acrossProjects: true }, undefined, listing()))).toEqual(
        expect.not.arrayContaining(["local-review"]),
      );

      shells = [shell(alpha, root)];
      expect(names(yield* session.list({ acrossProjects: true }, undefined, listing()))).toContain(
        "local-review",
      );
      shells = [shell(beta, root)];
      yield* session.list({ acrossProjects: true, refresh: true }, undefined, {
        ...listing(),
        projectId: beta,
      });
      shells = [shell(alpha, root), shell(beta, root)];
      const afterRemoval = yield* session.list({ acrossProjects: true }, undefined, listing());
      // alpha's scan was dropped while alpha was gone; only beta's rows remain.
      expect(
        (afterRemoval.catalog?.entries ?? [])
          .filter((entry) => entry.name === "local-review")
          .map((entry) => entry.projectId),
      ).toEqual([beta]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves out archived projects except the thread's own", () =>
    Effect.gen(function* () {
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.succeed([
          shell(alpha, "/work/alpha", "2026-12-01T00:00:00.000Z"),
          shell(beta, "/work/beta", "2026-12-01T00:00:00.000Z"),
        ]),
      });
      const listed = yield* session.list({ acrossProjects: true }, undefined, listing());
      const projectIds = new Set((listed.catalog?.entries ?? []).map((entry) => entry.projectId));
      expect([...projectIds].filter((id) => id !== undefined)).toEqual([alpha]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an empty partial catalog when projects cannot be read", () =>
    Effect.gen(function* () {
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.fail("store unavailable"),
      });
      const listed = yield* session.list({ acrossProjects: true }, undefined, listing());
      expect(listed.catalog).toEqual({ entries: [], partial: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("adds observed T3 tools only for the thread's own provider", () =>
    Effect.gen(function* () {
      const asked: Array<[ThreadId, ProviderInstanceId]> = [];
      const session = makeAgentToolsCatalogSession({
        listShells: Effect.succeed([]),
        pickerRegistry: {
          observedTools: (threadId, instanceId) =>
            Effect.sync(() => {
              asked.push([threadId, instanceId]);
              return observed;
            }),
        },
      });
      const own = yield* session.list(
        { pickerProvider: claude, threadId: thread },
        claude,
        listing(),
      );
      expect(own.observedT3Tools).toEqual(observed);

      const other = yield* session.list(
        { pickerProvider: codex, threadId: thread },
        claude,
        listing(),
      );
      expect(other.observedT3Tools).toBeUndefined();
      const noThread = yield* session.list({ pickerProvider: claude }, claude, listing());
      expect(noThread.observedT3Tools).toBeUndefined();
      expect(asked).toEqual([[thread, claude]]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
