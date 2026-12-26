// oxlint-disable effecttsgo/node-builtin-import -- temp-dir team fixtures, junctions and raw drift edits.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BotTeamSettings } from "@t3tools/shared/botTeamSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WorkflowDefinitions } from "../workflows/WorkflowRuntime.ts";
import * as BotTeamAcceptance from "./BotTeamAcceptance.ts";
import type { RoomDomainError } from "./workflowRoomLog.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const maker = (id: string) => ({ id, name: id, job: `Drafts ${id}`, writeRoots: [`drafts/${id}`] });
const TEAM: BotTeamSettings = {
  version: 1,
  coordinator: { preset: "default" },
  makers: [maker("writer"), maker("artist")],
  check: {
    mode: "scoped_copy",
    command: "node",
    args: ["checks/run.mjs"],
    files: ["checks/run.mjs", "checks/rules.json"],
    roots: ["drafts"],
  },
  reviewer: { enabled: true },
};
const PROJECT = ProjectId.make("p:main");
const COPY = ProjectId.make("p:copy");

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-accept-" }));
  const roots: Record<string, string> = {
    [PROJECT]: NodePath.join(base, "main"),
    [COPY]: NodePath.join(base, "copy"),
  };
  const at = (...rel: string[]) => NodePath.join(roots[PROJECT]!, ...rel);
  for (const dir of ["checks", "drafts"]) NodeFS.mkdirSync(at(dir), { recursive: true });
  NodeFS.writeFileSync(at("checks/run.mjs"), "process.exit(0)\n");
  NodeFS.writeFileSync(at("checks/rules.json"), "{}\n");
  const getById = (id: ProjectId) =>
    Effect.succeed(
      roots[id] ? Option.some({ id, workspaceRoot: roots[id] } as never) : Option.none(),
    );
  const services = yield* Layer.build(
    BotTeamAcceptance.layer.pipe(
      Layer.provideMerge(WorkflowTeamSetup.layer),
      Layer.provide(
        Layer.mergeAll(
          stub(ProjectService.ProjectService, { getById }),
          stub(ProjectStore.ProjectStoreV2, {
            list: () =>
              Effect.sync(() =>
                Object.values(roots).map((workspaceRoot) => ({ workspaceRoot }) as never),
              ),
          }),
          stub(WorkflowDefinitions, {}),
          stub(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed("env" as never),
          }),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest({ botsEnabled: true })),
      Layer.provideMerge(ServerConfig.layerTest(base, NodePath.join(base, "server"))),
    ),
  );
  const teams = Context.get(services, BotTeamAcceptance.BotTeamAcceptance);
  const { stateDir } = Context.get(services, ServerConfig.ServerConfig);
  const { updateSettings } = Context.get(services, ServerSettings.ServerSettingsService);
  const reviewed = (settings: BotTeamSettings) =>
    settings.check.files.map((path) => ({
      path,
      sha256: NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(at(path)))
        .digest("hex"),
    }));
  const accept = Effect.fnUntraced(function* (settings: BotTeamSettings = TEAM) {
    const { revision } = yield* teams.verify(PROJECT);
    const reviewedCheckFiles = reviewed(settings);
    return yield* teams.accept({
      projectId: PROJECT,
      settings,
      expectedRevision: revision,
      reviewedCheckFiles,
    });
  });
  const problem = <A, E extends { readonly problem: string }>(effect: Effect.Effect<A, E>) =>
    Effect.flip(effect).pipe(
      Effect.map((error) => error.problem),
      Effect.orDie,
    );
  const editJson = (rel: string, edit: (value: any) => void) => {
    const value = JSON.parse(NodeFS.readFileSync(at(rel), "utf8"));
    edit(value);
    NodeFS.writeFileSync(at(rel), JSON.stringify(value, null, 2));
  };
  const records = NodePath.join(stateDir, "bot-team-acceptance");
  const recordFile = () => NodePath.join(records, NodeFS.readdirSync(records)[0]!);
  const status = Effect.map(teams.verify(PROJECT), (result) => result.status);
  return {
    accept,
    at,
    editJson,
    problem,
    recordFile,
    recordRel: () => NodePath.relative(roots[PROJECT]!, recordFile()),
    records,
    reviewed,
    roots,
    status,
    teams,
    updateSettings: (patch: Parameters<typeof updateSettings>[0]) =>
      updateSettings(patch).pipe(Effect.orDie),
  };
});

type FixtureTest = (
  fixture: Effect.Success<typeof makeFixture>,
) => Effect.Effect<void, RoomDomainError>;
const runFixture = (test: FixtureTest) =>
  makeFixture.pipe(Effect.flatMap(test), Effect.provide(NodeServices.layer), Effect.scoped);
const live = (name: string, test: FixtureTest) => it.live(name, () => runFixture(test));

describe("BotTeamAcceptance", () => {
  live(
    "reports every kind of drift from the accepted team, and accepts it again once undone",
    (f) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* f.status, "none");
        const accepted = yield* f.accept();
        assert.deepInclude(accepted, { status: "accepted", settings: TEAM });
        const settings = (edit: (team: any) => void) => () =>
          f.editJson("team/settings.json", edit);
        const profile = (edit: (bot: any) => void) => () =>
          f.editJson("team/writer/profile.json", edit);
        const write = (rel: string, text: string) => () => NodeFS.writeFileSync(f.at(rel), text);
        const move = (rel: string) => () => NodeFS.renameSync(f.at(rel), f.at(`${rel}.moved`));
        const drifts: Array<[string, () => void, RegExp]> = [
          ["command", settings((t) => (t.check.command = "bun")), /check changed/],
          ["args", settings((t) => t.check.args.push("--skip")), /check changed/],
          ["mode", settings((t) => (t.check.mode = "direct_draft")), /check changed/],
          ["roots", settings((t) => delete t.check.roots), /check changed/],
          ["maker job", settings((t) => (t.makers[0].job = "Anything")), /makers changed/],
          ["write roots", settings((t) => t.makers[0].writeRoots.push("src")), /makers changed/],
          [
            "maker model",
            settings((t) => (t.makers[0].model = { instanceId: "claudeAgent", model: "other" })),
            /makers changed/,
          ],
          ["reviewer", settings((t) => (t.reviewer.enabled = false)), /reviewer changed/],
          ["unknown field", settings((t) => (t.check.shell = true)), /settings\.json: .*invalid/],
          ["broken settings", write("team/settings.json", "{"), /not valid JSON/],
          ["missing settings", move("team/settings.json"), /missing/],
          ["profile job", profile((p) => (p.job = "Anything")), /writer\/profile\.json changed/],
          ["profile roots", profile((p) => p.promotionRoots.push("src")), /writer\/profile\.json/],
          ["profile model", profile((p) => (p.model.model = "x")), /writer\/profile\.json/],
          ["check file edited", write("checks/run.mjs", "//"), /"checks\/run\.mjs" changed/],
          ["check file removed", move("checks/rules.json"), /"checks\/rules\.json" is missing/],
          ["copy root removed", move("drafts"), /"drafts" is missing/],
          ["corrupt record", () => NodeFS.writeFileSync(f.recordFile(), "{"), /can't be read/],
        ];
        const files = ["team/settings.json", "team/writer/profile.json", "checks/run.mjs"].map(
          (rel) => f.at(rel),
        );
        for (const [name, drift, reason] of drifts) {
          const before = [...files, f.recordFile()].map(
            (file) => [file, NodeFS.readFileSync(file)] as const,
          );
          drift();
          const result = yield* f.teams.verify(PROJECT);
          assert.strictEqual(result.status, "changed", name);
          if (result.status === "changed") assert.match(result.reasons.join("\n"), reason, name);
          for (const [file, bytes] of before) NodeFS.writeFileSync(file, bytes);
          for (const rel of ["team/settings.json", "checks/rules.json", "drafts"])
            if (NodeFS.existsSync(f.at(`${rel}.moved`))) {
              NodeFS.rmSync(f.at(rel), { force: true });
              NodeFS.renameSync(f.at(`${rel}.moved`), f.at(rel));
            }
          assert.strictEqual(yield* f.status, "accepted", `${name} undone`);
        }
        f.editJson("team/writer/profile.json", (p) => (p.paused = true));
        assert.strictEqual(yield* f.status, "accepted", "paused");
        yield* f.accept();
        assert.isTrue(
          JSON.parse(NodeFS.readFileSync(f.at("team/writer/profile.json"), "utf8")).paused,
        );
      }),
  );

  live("keeps acceptance on the exact folder it was given to", (f) =>
    Effect.gen(function* () {
      yield* f.accept();
      NodeFS.cpSync(f.roots[PROJECT]!, f.roots[COPY]!, { recursive: true });
      assert.strictEqual((yield* f.teams.verify(COPY)).status, "none");
      f.roots[PROJECT] = f.roots[COPY]!;
      assert.strictEqual(yield* f.status, "none");
    }),
  );

  live("refuses stale, concurrent and unreviewed accepts without trusting anything", (f) =>
    Effect.gen(function* () {
      const { revision: expectedRevision } = yield* f.teams.verify(PROJECT);
      const reviewedCheckFiles = f.reviewed(TEAM);
      const input = { projectId: PROJECT, settings: TEAM, expectedRevision, reviewedCheckFiles };
      const edited = [
        { ...reviewedCheckFiles[0]!, sha256: "0".repeat(64) },
        reviewedCheckFiles[1]!,
      ];
      for (const files of [edited, reviewedCheckFiles.slice(1)])
        assert.include(
          yield* f.problem(f.teams.accept({ ...input, reviewedCheckFiles: files })),
          "check files changed",
        );
      assert.isFalse(NodeFS.existsSync(f.at("team")));

      const both = yield* Effect.forEach(
        [input, input],
        (one) => Effect.exit(f.teams.accept(one)),
        { concurrency: 2 },
      );
      assert.strictEqual(both.filter(Exit.isSuccess).length, 1);
      assert.include(yield* f.problem(f.teams.accept(input)), "changed since you reviewed");

      const solo = { ...TEAM, makers: [maker("writer")] };
      assert.include(yield* f.problem(f.accept(solo)), '"artist" is in team/');
      assert.strictEqual(yield* f.status, "accepted");
    }),
  );

  live("refuses linked, oversized and other projects' check files", (f) =>
    Effect.gen(function* () {
      NodeFS.symlinkSync(f.at("checks"), f.at("linked"), "junction");
      NodeFS.writeFileSync(f.at("checks/big.json"), Buffer.alloc(1_048_577));
      const check = (patch: object) =>
        f.problem(f.accept({ ...TEAM, check: { ...TEAM.check, ...patch } }));
      assert.include(yield* check({ files: ["linked/run.mjs"] }), "Symlink");
      assert.include(yield* check({ roots: ["linked"] }), "Symlink");
      assert.include(yield* check({ files: ["checks/big.json"] }), "exceeds");
      f.roots["p:nested"] = f.at("checks");
      assert.include(yield* check({}), "another project");
      assert.strictEqual(yield* f.status, "none");
    }),
  );

  live("refuses write folders that lead somewhere the owner did not name", (f) =>
    Effect.gen(function* () {
      const writer = (writeRoot: string) => ({
        ...TEAM,
        makers: [{ ...maker("writer"), writeRoots: [writeRoot] }],
      });
      const refused = (writeRoot: string) => f.problem(f.accept(writer(writeRoot)));
      NodeFS.symlinkSync(f.at("checks"), f.at("linked"), "junction");
      assert.include(yield* refused("linked/posts"), "Symlink");
      assert.include(yield* refused("checks/run.mjs"), "not a folder");
      NodeFS.mkdirSync(f.at(".jeongu"));
      // Only a Windows disk that keeps short names has this second name for `.jeongu`.
      if (NodeFS.existsSync(f.at("JEONGU~1")))
        assert.include(yield* refused("JEONGU~1/new"), "protected folder");
      f.roots["p:nested"] = f.at("nested");
      assert.include(yield* refused("nested/posts"), "another project");
      assert.strictEqual((yield* f.accept(writer("drafts/new/posts"))).status, "accepted");
    }),
  );

  live("never accepts a check file it could not hash or that the record alone names", (f) =>
    Effect.gen(function* () {
      yield* f.accept();
      f.editJson(f.recordRel(), (r) => r.checkFiles.push({ path: "checks/x", sha256: "0" }));
      assert.strictEqual(yield* f.status, "changed");

      yield* f.accept();
      const realpath = NodeFS.promises.realpath;
      const target = f.at("checks/run.mjs");
      // Deletes the file between finding it and reading it.
      using _race = vi.spyOn(NodeFS.promises, "realpath").mockImplementation((async (
        path: string,
      ) => {
        const real = await realpath(path);
        if (real === target) NodeFS.rmSync(target, { force: true });
        return real;
      }) as never);
      const result = yield* f.teams.verify(PROJECT);
      assert.isFalse(NodeFS.existsSync(target));
      assert.deepInclude(result, { status: "changed" });
      assert.match(JSON.stringify(result), /run\.mjs\\" is missing/);
    }),
  );

  live("refuses a reviewer whose configured provider is Claude, also after accepting it", (f) =>
    Effect.gen(function* () {
      const model = { instanceId: "codex-work", model: "gpt-6.3-astra" };
      const team = { ...TEAM, reviewer: { enabled: true, model } };
      const drive = (driver: string) =>
        f.updateSettings({ providerInstances: { "codex-work": { driver } } } as never);
      yield* drive("codex");
      yield* f.accept(team);
      yield* drive("claudeAgent");
      assert.strictEqual(yield* f.status, "changed");
      assert.include(yield* f.problem(f.accept(team)), "different model family");
    }),
  );

  live("refuses to restore an archive whose bot is not the one it was made for", (f) =>
    Effect.gen(function* () {
      yield* f.accept();
      const { archiveId, archivePath } = yield* f.teams.retireBot({
        projectId: PROJECT,
        botId: "artist",
      });
      const restore = f.teams.restoreRetiredBot({ projectId: PROJECT, archiveId });
      f.editJson(`${archivePath}/manifest.json`, (man) => (man.maker.id = "other"));
      assert.include(yield* f.problem(restore), "invalid manifest");
      f.editJson(`${archivePath}/manifest.json`, (man) =>
        Object.assign(man, { botId: "coordinator", maker: null }),
      );
      NodeFS.renameSync(f.at("team/coordinator"), f.at("coordinator"));
      assert.include(yield* f.problem(restore), "coordinator");
      NodeFS.renameSync(f.at("coordinator"), f.at("team/coordinator"));
      assert.strictEqual(yield* f.status, "accepted");
    }),
  );

  live("retires and restores a bot, accepting only what a person already accepted", (f) =>
    Effect.gen(function* () {
      yield* f.accept();
      NodeFS.writeFileSync(f.at("team/writer/MEMORY.md"), "Keep hooks crisp.\n");
      const { archiveId } = yield* f.teams.retireBot({ projectId: PROJECT, botId: "writer" });
      const narrowed = yield* f.teams.verify(PROJECT);
      assert.deepInclude(narrowed, {
        status: "accepted",
        settings: { ...TEAM, makers: [maker("artist")] },
      });
      assert.isFalse(NodeFS.existsSync(f.at("team/writer")));

      const restore = f.teams.restoreRetiredBot({ projectId: PROJECT, archiveId });
      yield* restore;
      assert.strictEqual(
        NodeFS.readFileSync(f.at("team/writer/MEMORY.md"), "utf8"),
        "Keep hooks crisp.\n",
      );
      const saved = JSON.parse(NodeFS.readFileSync(f.at("team/settings.json"), "utf8"));
      assert.deepStrictEqual(saved.makers, [maker("artist"), maker("writer")]);
      assert.strictEqual(yield* f.status, "changed");
      assert.include(yield* f.problem(restore), "already restored");
      yield* f.accept(saved);
      assert.strictEqual(yield* f.status, "accepted");
    }),
  );

  live("pauses and resumes a bot without touching the acceptance", (f) =>
    Effect.gen(function* () {
      const accepted = yield* f.accept();
      const original = NodeFS.readFileSync(f.at("team/writer/profile.json"), "utf8");
      const read = () => JSON.parse(NodeFS.readFileSync(f.at("team/writer/profile.json"), "utf8"));
      const pause = (botId: string, paused: boolean) =>
        f.teams.setBotPaused({ projectId: PROJECT, botId, paused });
      yield* pause("writer", true);
      assert.isTrue(read().paused);
      assert.deepStrictEqual(yield* f.teams.verify(PROJECT), accepted);
      yield* pause("writer", false);
      assert.strictEqual(NodeFS.readFileSync(f.at("team/writer/profile.json"), "utf8"), original);
      assert.include(yield* f.problem(pause("coordinator", true)), "without its coordinator");
      assert.include(yield* f.problem(pause("ghost", true)), "no readable profile");

      f.editJson("team/writer/profile.json", (p) => (p.job = "Anything"));
      yield* pause("writer", true);
      assert.strictEqual(yield* f.status, "changed");
    }),
  );

  live("shows what to review, and refuses changes that can't leave a working team", (f) =>
    Effect.gen(function* () {
      const inspect = (settings?: unknown) => f.teams.inspect({ projectId: PROJECT, settings });
      const { verification, checkFiles, problems } = yield* inspect(TEAM);
      assert.deepStrictEqual([checkFiles, problems], [f.reviewed(TEAM), []]);
      const typo = { ...TEAM, check: { ...TEAM.check, root: ["drafts"] } };
      assert.match((yield* inspect(typo)).problems.join(), /root/);
      const review = { projectId: PROJECT, expectedRevision: verification.revision };
      const input = { ...review, reviewedCheckFiles: checkFiles };
      assert.match(yield* f.problem(f.teams.accept({ ...input, settings: typo })), /root/);
      yield* f.teams.accept({ ...input, settings: TEAM });

      const retire = (botId: string) => f.teams.retireBot({ projectId: PROJECT, botId });
      assert.include(yield* f.problem(retire("../outside")), "Invalid botId");
      assert.include(yield* f.problem(retire("coordinator")), "without its coordinator");
      NodeFS.symlinkSync(f.at("checks"), f.at("team/evil"), "junction");
      assert.include(yield* f.problem(retire("evil")), "Symlink");
      NodeFS.unlinkSync(f.at("team/evil"));
      const { archiveId } = yield* retire("writer");
      assert.include(yield* f.problem(retire("artist")), "only maker");
      assert.strictEqual(yield* f.status, "accepted");

      yield* f.updateSettings({ botsEnabled: false });
      const restoring = f.teams.restoreRetiredBot({ projectId: PROJECT, archiveId });
      const pausing = f.teams.setBotPaused({ projectId: PROJECT, botId: "artist", paused: true });
      for (const change of [f.accept(), retire("artist"), restoring, pausing] as const)
        assert.include(yield* f.problem<unknown, RoomDomainError>(change), "Bots are off");
      assert.strictEqual(yield* f.status, "accepted");
    }),
  );

  // Undoing the drift, or restoring the bot, makes the files match the old record again.
  it.live.each(["checks/run.mjs", "team/settings.json", "team/writer/profile.json"])(
    "retiring a bot never accepts an earlier edit to %s",
    (rel) =>
      runFixture((f) =>
        Effect.gen(function* () {
          yield* f.accept();
          const original = NodeFS.readFileSync(f.at(rel), "utf8");
          NodeFS.writeFileSync(
            f.at(rel),
            original.replace("exit(0)", "exit(1)").replace("Drafts writer", "Anything"),
          );
          const { archiveId } = yield* f.teams.retireBot({ projectId: PROJECT, botId: "artist" });
          assert.strictEqual(yield* f.status, "changed");
          NodeFS.writeFileSync(f.at(rel), original);
          assert.strictEqual(yield* f.status, "changed", "undone");
          yield* f.teams.restoreRetiredBot({ projectId: PROJECT, archiveId });
          assert.strictEqual(yield* f.status, "changed", "restored");
        }),
      ),
  );

  live("leaves the team unaccepted when it stops between saving and recording", (f) =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(NodePath.dirname(f.records), { recursive: true });
      NodeFS.writeFileSync(f.records, "");
      assert.include(yield* f.problem(f.accept()), "could not record");
      assert.isTrue(NodeFS.existsSync(f.at("team/settings.json")));
      NodeFS.rmSync(f.records);
      assert.strictEqual(yield* f.status, "none");

      yield* f.accept();
      const earlier = NodeFS.readFileSync(f.recordFile());
      yield* f.accept({ ...TEAM, reviewer: { enabled: false } });
      NodeFS.writeFileSync(f.recordFile(), earlier);
      assert.strictEqual(yield* f.status, "changed");
    }),
  );
});
