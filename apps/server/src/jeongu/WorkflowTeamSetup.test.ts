// oxlint-disable effecttsgo/node-builtin-import -- temp-dir git/junction fixtures and SHA-256 verification for WorkflowTeamSetup tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { renderTeamBlueprint, validateTeamBlueprint } from "@t3tools/shared/teamBlueprint";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import { loadDefinitions, WorkflowDefinitions } from "../workflows/WorkflowRuntime.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const sha256 = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
const gitEnv = () => ({
  ...process.env,
  ...VcsProcess.unsetInheritedRepositoryEnv(process.env, HostProcess.Platform.defaultValue()),
});
const failMsg = <A, R>(eff: Effect.Effect<A, WorkflowTeamSetup.WorkflowTeamSetupError, R>) =>
  Effect.flip(eff).pipe(Effect.map((e) => e.problem));
const GI = [".jeongu/bot-staging/", ".jeongu/bot-backup/", ".jeongu/room-log.ndjson"];
const BP = {
  coordinatorPreset: "default" as const,
  makers: [{ id: "copywriter", name: "Copywriter", job: "Drafts", writeRoots: ["drafts/posts"] }],
  blindCriticEnabled: true,
  cliCheckCommand: "npm",
  cliCheckArgs: ["run", "check"],
};
const [eq, inc] = [assert.deepStrictEqual, assert.include];
const OK_PROC = {
  code: 0 as never,
  stdout: "ok",
  stderr: "",
  timedOut: false,
} as unknown as ProcessRunner.ProcessRunOutput;
const mkDefsStub = (
  directory: string,
  defs: Map<string, string>,
  st: { removeCalls: number; failNextSave: boolean },
) => {
  const err = { changed: false, problems: [{ message: "Simulated compile error" }] };
  const ok = { changed: true, problems: [] };
  return stub(WorkflowDefinitions, {
    read: Effect.sync(() => {
      const files = [...defs].map(([name, source]) => ({
        name,
        source,
        workflows: [],
        problems: [],
      }));
      return { directory, single: false, problems: [], revision: defs.size, problem: null, files };
    }),
    save: (name, source) =>
      Effect.sync(() =>
        st.failNextSave ? ((st.failNextSave = false), err) : (defs.set(name, source), ok),
      ),
    remove: () => Effect.sync(() => (st.removeCalls++, ok)),
  });
};

function runGeneratedWorkflow(wfFile: string, projectId: ProjectId, gitRoot: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const defs = yield* loadDefinitions(wfFile);
    eq([defs.length, defs[0]?.triggers], [1, []]);
    eq(defs[0]?.asks, { review: "Review", clarify: "Clarification" });
    const starts: Array<[string, string | undefined, boolean, ReadonlyArray<string> | undefined]> =
      [];
    const out = new Map<
      string,
      { output: Schema.Json; executedModel: string; executedFamily: string }
    >();
    const put = (tid: string, output: Schema.Json, executedModel: string, executedFamily: string) =>
      out.set(tid, { output, executedModel, executedFamily });
    const startAgent = (i: Parameters<WorkflowAgents["Service"]["start"]>[0]) =>
      Effect.sync(() => {
        const [step, tid, pol] = [i.origin.step, `t:${i.origin.step}`, i.launch?.rolePolicy];
        starts.push([step, i.project, pol?.readOnly === true, pol?.writeRoots]);
        if (step === "coordinator")
          put(
            tid,
            { action: "delegate", targetBot: "copywriter", brief: "Go", reason: "Fit" },
            "claude-sonnet-5-5",
            "claude",
          );
        else if (step.startsWith("maker-")) {
          const rel = `.jeongu/bot-staging/${i.origin.runId}/post.md`;
          NodeFS.mkdirSync(path.dirname(path.join(gitRoot, rel)), { recursive: true });
          NodeFS.writeFileSync(path.join(gitRoot, rel), "Published launch draft\n");
          const item = {
            id: "p1",
            path: rel,
            targetPath: "drafts/posts/post.md",
            label: "post.md",
          };
          put(tid, { summary: "Ready", items: [item] }, "claude-opus-5-5", "claude");
        } else if (step.startsWith("critic-"))
          put(tid, { verdict: "pass", summary: "Solid" }, "gpt-6.3-astra", "codex");
        return { threadId: tid, turnId: `n:${starts.length}` };
      });
    const agents = Layer.succeed(
      WorkflowAgents,
      WorkflowAgents.of({
        start: startAgent,
        result: (t) =>
          Effect.succeed({ ending: "completed", detail: "", reply: "ok", ...out.get(t.threadId) }),
        interrupt: () => Effect.succeed("ended"),
        humanWaitIntervals: () => Effect.succeed([]),
      }),
    );
    const db = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.tap((ctx) => runMigrations().pipe(Effect.provide(ctx))),
    );
    const deps = Layer.mergeAll(
      agents,
      stub(ProcessRunner.ProcessRunner, { run: () => Effect.succeed(OK_PROC) }),
      WorkflowStepAuditStore.layer.pipe(Layer.provide(db)),
      EffectNodeCrypto.layer,
      db,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    const wf = yield* Effect.provide(
      Workflows.Workflows,
      yield* Layer.build(WorkflowEngine.layer(defs).pipe(Layer.provideMerge(deps))),
    );
    const run = yield* wf.start(
      "alpha-app-team",
      { projectId, projectRoot: gitRoot, prompt: "Draft" },
      { idempotencyKey: "e2e-1" },
    );
    const q = Option.getOrThrow(
      yield* Stream.runHead(
        Stream.concat(Stream.make(null), wf.watch).pipe(
          Stream.mapEffect(() => wf.get(run.runId)),
          Stream.map((d) =>
            d.run.status === "paused" || d.run.status === "stopped"
              ? { err: `${d.run.status}: ${d.run.detail}` }
              : d.questions.find((x) => x.name === "review-r1"),
          ),
          Stream.filter((x): x is NonNullable<typeof x> => x !== undefined),
        ),
      ),
    );
    if ("err" in q) assert.fail(q.err);
    const req = q.request as {
      humanOnly?: boolean;
      approvalScope?: string;
      revisionHash?: string;
      data: { review: WorkflowReviewCardData };
    };
    eq([req.humanOnly, req.approvalScope, typeof req.revisionHash], [true, "creative", "string"]);
    eq(
      req.data.review.checks?.map((c) => c.provenance),
      ["cli", "blind_critic"],
    );
    const who = { label: "jbk", sessionId: "s1" };
    yield* wf.answer(run.runId, "review-r1", { choice: "Approve" }, who, {
      revisionHash: req.revisionHash!,
    });
    const done = yield* wf.waitFor(run.runId, (r) => r.endedAt !== null || r.status === "paused");
    assert.include(done.detail ?? "", "JeonGu no longer places Bot drafts in your project.");
    eq(
      [
        NodeFS.existsSync(path.join(gitRoot, "drafts/posts/post.md")),
        NodeFS.readFileSync(path.join(gitRoot, `.jeongu/bot-staging/${run.runId}/post.md`), "utf8"),
      ],
      [false, "Published launch draft\n"],
    );
    eq(
      [done.status, starts.map(([s, p, ro]) => `${s}:${p}:${ro}`), starts[1]?.[3]],
      [
        "stopped",
        [
          `coordinator:${projectId}:true`,
          `maker-r1:${projectId}:false`,
          `critic-r1:${projectId}:true`,
        ],
        [`.jeongu/bot-staging/${run.runId}`],
      ],
    );
  });
}

describe("WorkflowTeamSetup", () => {
  it.live("scans, applies, runs generated workflow, and reversibly retires/restores bots", () =>
    Effect.gen(function* () {
      const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-" });
      const j = (...xs: string[]) => path.join(...xs);
      const [rd, wr, ex] = [fs.readFileString, fs.writeFileString, fs.exists];
      const mkDir = (p: string) => fs.makeDirectory(p, { recursive: true });
      const [gitRoot, plainRoot] = [j(base, "Alpha App"), j(base, "Plain Dir")];
      const [pGit, pPlain] = [ProjectId.make("p:git"), ProjectId.make("p:plain")];
      const roots: Record<string, string> = { [pGit]: gitRoot, [pPlain]: plainRoot };
      yield* Effect.all([mkDir(gitRoot), mkDir(plainRoot)]);
      const initOpts = { cwd: gitRoot, env: gitEnv(), windowsHide: true };
      NodeChildProcess.execFileSync("git", ["init", "-q"], initOpts);
      yield* wr(j(gitRoot, "decisions.md"), "# Decisions\n- PAUSE: hold.\n");
      yield* wr(j(gitRoot, "package.json"), JSON.stringify({ scripts: { check: "vp run check" } }));
      yield* wr(j(gitRoot, ".gitignore"), "node_modules/\n");
      const savedDefs = new Map<string, string>();
      const state = { removeCalls: 0, failNextSave: false };
      const getById = (id: ProjectId) =>
        Effect.succeed(
          roots[id] ? Option.some({ id, workspaceRoot: roots[id] } as never) : Option.none(),
        );
      const makeSetup = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
        Effect.provide(
          WorkflowTeamSetup.WorkflowTeamSetup,
          Layer.provide(
            WorkflowTeamSetup.layer,
            Layer.mergeAll(
              stub(ProjectService.ProjectService, { getById }),
              ServerSettings.layerTest(settings),
              mkDefsStub(j(base, "workflows"), savedDefs, state),
            ),
          ),
        );
      const setup = yield* makeSetup({ botsEnabled: true });
      const scan = (projectId: ProjectId) => setup.scanWorkspaceForSetup({ projectId });
      const s0 = yield* scan(pGit);
      eq(
        [s0.workflowName, s0.isGitRepo, s0.hasDecisionsMd, s0.missingGitignoreEntries],
        ["alpha-app-team", true, true, GI],
      );
      assert.isTrue(
        s0.activeHolds.some((h) => h.includes("PAUSE")) &&
          s0.detectedCheckers.some((c) => c.label.includes("check")),
      );

      const valid = validateTeamBlueprint(BP);
      assert.isTrue(valid.ok);
      const hashOf = (n: string) =>
        sha256(renderTeamBlueprint(n, valid.ok ? valid.value : BP).workflowSource);
      const apply = (projectId: ProjectId, expectedScriptSha256: string) =>
        setup.applyTeamBlueprint({ projectId, blueprint: BP, expectedScriptSha256 });
      const retire = (botId: string, archiveWorkflow = false) =>
        setup.retireBot({ projectId: pGit, botId, archiveWorkflow });
      const hash = hashOf(s0.workflowName);

      const botsOff = yield* makeSetup({});
      const save = { projectId: pGit, blueprint: BP, expectedScriptSha256: hash };
      inc(yield* failMsg(botsOff.applyTeamBlueprint(save)), "Bots are off");
      const retiring = { projectId: pGit, botId: "copywriter" };
      inc(yield* failMsg(botsOff.retireBot(retiring)), "Bots are off");
      const restoring = { projectId: pGit, archiveId: "a" };
      inc(yield* failMsg(botsOff.restoreRetiredBot(restoring)), "Bots are off");
      inc(yield* failMsg(apply(pGit, "0".repeat(64))), "digest");
      assert.equal(savedDefs.size, 0);
      state.failNextSave = true;
      inc(yield* failMsg(apply(pGit, hash)), "Simulated compile error");
      assert.isFalse(yield* ex(j(gitRoot, "team", "team.json")));

      const applied = yield* apply(pGit, hash);
      eq(
        [applied.workflowFileName, applied.backupDir !== null, applied.gitignoreAdded],
        ["alpha-app-team.ts", true, GI],
      );
      const gi = yield* rd(j(gitRoot, ".gitignore"));
      assert.isTrue(
        gi.includes("node_modules/") &&
          gi.includes(".jeongu/bot-staging/") &&
          !gi.includes("drafts/"),
      );
      const giPath = j(gitRoot, ".gitignore");
      const giState = () => {
        const { ino, mtimeNs } = NodeFS.statSync(giPath, { bigint: true });
        return [NodeFS.readFileSync(giPath, "latin1"), ino, mtimeNs];
      };
      for (const [before, added, suffix] of [
        ["caf\xe9/\r\ndist/", GI, `\r\n${GI.join("\r\n")}\r\n`],
        [`caf\xe9/\n${GI[0]}\n`, GI.slice(1), `${GI.slice(1).join("\n")}\n`],
        [`\xef\xbb\xbf${GI.join("\n")}\n`, [], ""],
      ] as const) {
        NodeFS.writeFileSync(giPath, before, "latin1");
        eq((yield* scan(pGit)).missingGitignoreEntries, [...added]);
        eq((yield* apply(pGit, hash)).gitignoreAdded, [...added]);
        const written = giState();
        eq(written[0], before + suffix);
        const rerun = yield* apply(pGit, hash);
        eq([rerun.gitignoreAdded, giState()], [[], written]);
      }
      eq(JSON.parse(yield* rd(j(gitRoot, "team", "team.json"))), {
        teamWorkflow: "alpha-app-team",
      });
      eq((yield* scan(pGit)).activeBots.find((b) => b.id === "copywriter")?.writeRoots, [
        "drafts/posts",
      ]);

      const wfFile = j(base, "alpha-app-team.ts");
      yield* wr(wfFile, savedDefs.get("alpha-app-team.ts") ?? "");
      yield* runGeneratedWorkflow(wfFile, pGit, gitRoot);

      const [badRoot, pBad] = [j(base, "Bad Target"), ProjectId.make("p:bad")];
      roots[pBad] = badRoot;
      yield* mkDir(j(badRoot, "team", "team.json"));
      inc(yield* failMsg(apply(pBad, hashOf("bad-target-team"))), "not a regular file");
      const scanPlain = yield* scan(pPlain);
      const appPlain = yield* apply(pPlain, hashOf(scanPlain.workflowName));
      eq(
        [
          savedDefs.has("bad-target-team.ts"),
          scanPlain.isGitRepo,
          appPlain.gitignoreAdded,
          yield* ex(j(plainRoot, ".gitignore")),
        ],
        [false, false, [], false],
      );

      const [botDir, botMem] = [
        j(gitRoot, "team", "copywriter"),
        j(gitRoot, "team", "copywriter", "MEMORY.md"),
      ];
      yield* wr(botMem, "Keep hooks crisp.\n");
      const ret = yield* retire("copywriter", true);
      eq([state.removeCalls, ret.workflowArchived, yield* ex(botDir)], [0, true, false]);
      state.failNextSave = true;
      const restore = (restoreWorkflow = false) =>
        setup.restoreRetiredBot({ projectId: pGit, archiveId: ret.archiveId, restoreWorkflow });
      inc(yield* failMsg(restore(true)), "Simulated compile error");
      assert.isFalse(yield* ex(botDir));
      const rest = yield* restore(true);
      eq(
        [rest.botId, rest.workflowRestored, state.removeCalls, yield* rd(botMem)],
        ["copywriter", true, 0, "Keep hooks crisp.\n"],
      );
      inc(yield* failMsg(restore()), "already restored");
      inc(yield* failMsg(retire("../outside")), "Invalid botId");
      const outDir = j(base, "outside-secret");
      yield* mkDir(outDir);
      NodeFS.symlinkSync(outDir, j(gitRoot, "team", "evil"), "junction");
      inc(yield* failMsg(retire("evil")), "Symlink");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
