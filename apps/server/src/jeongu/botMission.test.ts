// oxlint-disable effecttsgo/node-builtin-import -- a real project folder, a real check command and real deliveries.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { BotTeamSettings } from "@t3tools/contracts/workflow";
import { renderBotTeamProfiles } from "@t3tools/shared/botTeamSettings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { botMissionBuiltIn, loadBuiltIn } from "../workflows/builtIn.ts";
import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { linkBotThread } from "./botMissionFiles.ts";
import * as BotMissionHost from "./BotMissionHost.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];
type Audits = WorkflowStepAuditStore["Service"];
type Host = BotMissionHost.BotMissionHost["Service"];
const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const PROMPT = "Write the launch post";
const CHECKER = `import * as fs from "node:fs";
fs.appendFileSync(process.argv[2], "ran\\n");
const bad = fs.readdirSync("posts").some((f) => fs.readFileSync("posts/" + f, "utf8").includes("BROKEN"));
process.exit(bad ? 3 : 0);
`;

/** A project with an accepted team of two makers, and a server whose agents follow `script`. */
const setup = Effect.gen(function* () {
  const base = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.mkdtempSync(
        NodePath.join(NodeFS.realpathSync.native(NodeOS.tmpdir()), "bot-mission-"),
      ),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const root = NodePath.join(base, "project");
  const ran = NodePath.join(base, "ran.txt");
  const at = (rel: string) => NodePath.join(root, rel);
  const put = (rel: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(at(rel)), { recursive: true });
    NodeFS.writeFileSync(at(rel), text);
  };
  const read = (rel: string) =>
    NodeFS.existsSync(at(rel)) ? NodeFS.readFileSync(at(rel), "utf8") : null;
  const list = (rel: string) => (NodeFS.existsSync(at(rel)) ? NodeFS.readdirSync(at(rel)) : []);
  const maker = (id: string) => ({ id, name: id, job: `Drafts ${id}`, writeRoots: ["posts"] });
  const settings: BotTeamSettings = {
    version: 1,
    coordinator: { preset: "default" },
    makers: [maker("writer"), maker("artist")],
    check: {
      mode: "scoped_copy",
      command: process.execPath,
      args: ["checks/run.mjs", ran],
      files: ["checks/run.mjs"],
    },
    reviewer: { enabled: true },
  };
  for (const { rel, contents } of renderBotTeamProfiles(settings)) put(rel, contents);
  put("checks/run.mjs", CHECKER);
  put("posts/a.md", "a original");
  const pause = (id: string, paused: boolean) => {
    const rel = `team/${id}/profile.json`;
    put(rel, JSON.stringify({ ...JSON.parse(read(rel)!), paused }));
  };

  const starts: Array<Started> = [];
  /** Steps whose agent can't be started the next time. */
  const failing = new Set<string>();
  /** What the agents of a run still wait for before they answer. */
  const working = new Map<string, Effect.Effect<void>>();
  /** What each step's agent does before it answers, and the answer it gives. */
  const script: Record<string, (runId: string) => Schema.Json> = {};
  const draft = (round: number, files: Record<string, string>) => {
    script[`maker-r${round}`] = (runId) => {
      for (const [name, text] of Object.entries(files))
        put(`.jeongu/bot-staging/${runId}/r${round}/posts/${name}`, text);
      return { summary: `MAKER SAYS ${round}` };
    };
  };
  const answerOf = ({ origin }: Started): Schema.Json => {
    const scripted = script[origin.step];
    if (scripted) return scripted(origin.runId);
    return origin.step.startsWith("critic")
      ? { verdict: "pass", summary: "Good" }
      : { action: "delegate", targetBot: "writer", brief: "Go", reason: "Fits" };
  };
  const agents = WorkflowAgents.of({
    start: (input) =>
      Effect.suspend(() => {
        const { runId, step } = input.origin;
        if (failing.delete(step)) return Effect.fail(new WorkflowAgentError({ reason: "Busy." }));
        starts.push(input);
        return Effect.succeed({ threadId: input.thread ?? `${step}:${runId}`, turnId: input.key });
      }),
    result: ({ turnId }) =>
      Effect.gen(function* () {
        yield* working.get(turnId.split("/")[0]!) ?? Effect.void;
        const input = starts.find(({ key }) => key === turnId)!;
        const isCritic = input.origin.step.startsWith("critic");
        const executed = isCritic
          ? { executedFamily: "codex", executedDriver: "codex", executedModel: "gpt-6.3-astra" }
          : {
              executedFamily: "claude",
              executedDriver: "claudeAgent",
              executedModel: "claude-opus-5-6",
            };
        const output = answerOf(input);
        return { ending: "completed" as const, detail: "", reply: "", output, ...executed };
      }),
    interrupt: () => Effect.succeed("ended" as const),
    humanWaitIntervals: () => Effect.succeed([]),
  });

  const project = { projectId: "p:1", workspaceRoot: root } as never;
  /** Every project the server knows. */
  const projects = [project];
  const database = Layer.mergeAll(WorkflowStepAuditStore.layer, AuthSessions.layer).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(EffectNodeCrypto.layer),
  );
  const services = yield* Layer.build(
    BotMissionHost.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ProcessRunner.layer,
          ServerSettings.layerTest({ botsEnabled: true }),
          stub(ProjectStore.ProjectStoreV2, {
            list: () => Effect.sync(() => [...projects]),
            get: () => Effect.succeedSome(project),
          }),
          stub(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([
              {
                instanceId: "codex",
                driver: "codex",
                enabled: true,
                installed: true,
                models: [{ slug: "gpt-6.3-astra" }],
              } as never,
            ]),
          }),
          stub(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed("env" as never),
          }),
        ),
      ),
      Layer.provideMerge(database),
    ),
  );
  yield* runMigrations().pipe(Effect.provide(services));
  const sessions = Context.get(services, AuthSessions.AuthSessionRepository);
  const now = yield* DateTime.now;
  for (const [id, scope] of [
    ["owner", AuthTerminalOperateScope],
    ["phone", AuthOrchestrationOperateScope],
  ] as const)
    yield* sessions.create({
      sessionId: AuthSessionId.make(id),
      subject: id,
      scopes: [scope],
      method: "bearer-access-token",
      client: {
        label: id,
        ipAddress: null,
        userAgent: null,
        deviceType: "desktop",
        os: null,
        browser: null,
      },
      issuedAt: now,
      expiresAt: DateTime.makeUnsafe("9999-01-01T00:00:00Z"),
    });
  const realHost = Context.get(services, BotMissionHost.BotMissionHost);
  const realAudits = Context.get(services, WorkflowStepAuditStore);
  const cleanUps = new Map<string, Deferred.Deferred<void>>();
  const cleanUpOf = (runId: string) => {
    const known = cleanUps.get(runId) ?? Deferred.makeUnsafe<void>();
    cleanUps.set(runId, known);
    return known;
  };
  const definitions = (yield* loadBuiltIn(botMissionBuiltIn)).map((one) => ({
    ...one,
    onEnd: (...input: Parameters<NonNullable<typeof one.onEnd>>) =>
      Effect.tap(one.onEnd!(...input), () => Deferred.succeed(cleanUpOf(input[1].id), undefined)),
  }));

  /** Runs `use` on a server started anew on the same database. */
  const boot = <A, E>(
    use: (server: Effect.Success<ReturnType<typeof serverOf>>) => Effect.Effect<A, E>,
    host: Partial<Host> = {},
    audits: Partial<Audits> = {},
  ) => Effect.scoped(Effect.flatMap(serverOf(host, audits), use));
  const serverOf = Effect.fnUntraced(function* (host: Partial<Host>, audits: Partial<Audits>) {
    const engine = yield* Layer.build(
      WorkflowEngine.layer(definitions).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, agents)),
        Layer.provide(Layer.succeed(BotMissionHost.BotMissionHost, { ...realHost, ...host })),
        Layer.provide(Layer.succeed(WorkflowStepAuditStore, { ...realAudits, ...audits })),
        Layer.provide(Layer.succeedContext(services)),
      ),
    );
    const live = Context.get(engine, Workflows.Workflows);
    const asked = Effect.fnUntraced(function* (runId: string, name: string) {
      yield* live.waitFor(runId, (run) => run.detail === name || run.endedAt !== null);
      const question = (yield* live.get(runId)).questions.find((one) => one.name === name);
      return question?.request as {
        readonly revisionHash?: string;
        readonly choices: ReadonlyArray<string>;
        readonly data: {
          readonly review: {
            readonly summary: string;
            readonly items: ReadonlyArray<{ path: string; targetPath: string }>;
            readonly checks: ReadonlyArray<Record<string, string>>;
          };
        };
      };
    });
    return {
      live,
      asked,
      start: (key = "k") =>
        Effect.map(
          live.start(
            botMissionBuiltIn.name,
            {
              environmentId: "env",
              projectId: "p:1",
              projectRoot: root,
              canonicalProjectRoot: normalizeProjectPathForComparison(root),
              prompt: PROMPT,
              settings,
              checkFiles: [
                {
                  path: "checks/run.mjs",
                  sha256: NodeCrypto.createHash("sha256").update(CHECKER).digest("hex"),
                },
              ],
            },
            { idempotencyKey: key },
          ),
          ({ runId }) => runId,
        ),
      /** Waits for the clean-up a cancelled run is owed. */
      cleaned: (runId: string) => Deferred.await(cleanUpOf(runId)),
      pick: Effect.fnUntraced(function* (
        runId: string,
        name: string,
        choice: string,
        sessionId = "owner",
      ) {
        const { revisionHash } = yield* asked(runId, name);
        const answer = { choice, reason: "Fix it" };
        yield* live.answer(runId, name, answer, { label: sessionId, sessionId }, { revisionHash });
      }),
      ended: (runId: string) => live.waitFor(runId, (run) => run.endedAt !== null),
    };
  });
  /** Moves the open question's time limit into the past. Returns how many days it had. */
  const expireQuestion = Effect.fnUntraced(function* (runId: string) {
    const sql = Context.get(services, SqlClient.SqlClient);
    const [row] = yield* sql<{ days: number }>`
      SELECT ROUND(julianday(deadline) - julianday(opened_at)) AS days
      FROM workflow_waits WHERE run_id = ${runId} AND deadline IS NOT NULL`;
    yield* sql`UPDATE workflow_waits SET deadline = opened_at WHERE run_id = ${runId}`;
    return Number(row?.days);
  });
  /** Loses the records of every step, or of those named like `step`. */
  const forgetAudits = (step = "%") =>
    Context.get(services, SqlClient.SqlClient)`
      DELETE FROM jeongu_workflow_step_audit WHERE step_name LIKE ${step}`.pipe(Effect.orDie);
  const archived = (runId: string) =>
    list(`.jeongu/bot-staging/${runId}`).length === 0 &&
    list(".jeongu/bot-backup").includes(`${runId}-rejected`);
  const steps = () => starts.map(({ origin }) => origin.step);
  const runs = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "").length / 4;
  /** On the real clock, which a check's own time limit runs on. */
  const bootLive: typeof boot = (...input) => TestClock.withLive(boot(...input));
  return {
    archived,
    boot,
    bootLive,
    draft,
    expireQuestion,
    failing,
    forgetAudits,
    pause,
    projects,
    put,
    read,
    realAudits,
    realHost,
    root,
    runs,
    script,
    sessions,
    settings,
    starts,
    steps,
    working,
  };
});
type Fixture = Effect.Success<typeof setup>;
const mission = <E>(name: string, test: (fixture: Fixture) => Effect.Effect<void, E>) =>
  it.effect(name, () => setup.pipe(Effect.flatMap(test), Effect.scoped));
/** For a server that runs no check: its long waits and its shutdown take no real time. */
const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 minute")));

mission("a failed draft can only be revised, and a person delivers the one that passes", (f) =>
  f.bootLive(({ start, asked, pick, ended }) =>
    Effect.gen(function* () {
      f.put("team/writer/thread.json", JSON.stringify({ current: "t:old", history: [] }));
      f.draft(1, { "a.md": "BROKEN" });
      f.draft(2, { "a.md": "a new", "b.md": "b new" });
      const runId = yield* start();
      const first = yield* asked(runId, "review-r1-1");
      assert.deepStrictEqual(first.choices, ["revise", "reject"]);
      assert.deepInclude(first.data.review.checks[0]!, {
        label: "Command failed",
        status: "fail",
        provenance: "cli",
        coverage: "current",
      });
      for (const choice of ["approve", "recheck"])
        assert.include(
          (yield* Effect.flip(pick(runId, "review-r1-1", choice))).message,
          `"${choice}" can't be chosen now.`,
        );
      yield* pick(runId, "review-r1-1", "revise");

      const second = yield* asked(runId, "review-r2-1");
      assert.deepStrictEqual(second.choices, ["approve", "revise", "reject"]);
      assert.deepStrictEqual(
        second.data.review.checks.map((row) => [row["label"], row["status"], row["provenance"]]),
        [
          ["Command passed (scoped copy)", "pass", "cli"],
          ["Independent review", "pass", "blind_critic"],
        ],
      );
      const staged = `.jeongu/bot-staging/${runId}`;
      assert.deepStrictEqual(
        second.data.review.items.map(({ path, targetPath }) => [path, targetPath]),
        [
          [`${staged}/r2/posts/a.md`, "posts/a.md"],
          [`${staged}/r2/posts/b.md`, "posts/b.md"],
        ],
      );
      assert.deepStrictEqual(f.steps(), ["coordinator-1", "maker-r1", "maker-r2", "critic-r2-a1"]);
      const [, made, revised, critic] = f.starts;
      assert.deepStrictEqual(
        made!.launch?.rolePolicy?.writeRoots,
        [1, 2, 3, 4, 5].map((round) => `${staged}/r${round}`),
      );
      assert.includeMembers(
        [...made!.launch!.rolePolicy!.disallowedTools!],
        ["Bash", "PowerShell"],
      );
      assert.deepStrictEqual(made!.model?.options, [{ id: "effort", value: "high" }]);
      assert.strictEqual(revised!.thread, `maker-r1:${runId}`);
      assert.isUndefined(critic!.thread);
      assert.isTrue(critic!.launch?.rolePolicy?.readOnly);
      assert.isTrue(critic!.launch?.rolePolicy?.disableAutoMemory);
      assert.include(critic!.prompt, PROMPT);
      assert.notInclude(critic!.prompt, "MAKER SAYS");
      const link = JSON.parse(f.read("team/writer/thread.json")!);
      const threadId = `maker-r1:${runId}`;
      assert.deepInclude(link, { current: threadId, threadId, runId });
      assert.strictEqual(link.history[0].threadId, "t:old");

      // A device without terminal access changes nothing, and does not cost the draft.
      yield* pick(runId, "review-r2-1", "approve", "phone");
      const again = yield* asked(runId, "review-r2-2");
      assert.include(again.data.review.summary, "Not applied.");
      assert.strictEqual(f.read("posts/a.md"), "a original");
      yield* pick(runId, "review-r2-2", "approve");
      const done = yield* ended(runId);
      assert.deepStrictEqual(
        [done.status, done.result],
        ["completed", { summary: "MAKER SAYS 2", files: ["posts/a.md", "posts/b.md"] }],
      );
      assert.deepStrictEqual([f.read("posts/a.md"), f.read("posts/b.md")], ["a new", "b new"]);
      assert.strictEqual(
        f.read(`.jeongu/bot-backup/${runId}-replaced/r2/posts/a.md`),
        "a original",
      );
    }),
  ),
);

mission("a check cut off by a restart is not run again until a person asks", (f) =>
  Effect.gen(function* () {
    const options = [{ id: "fastMode", value: true }];
    const model = { instanceId: "codex", model: "gpt-6.3-astra", options };
    Object.assign(f.settings, { reviewer: { enabled: true, model } });
    f.draft(1, { "a.md": "a new" });
    const checking = yield* Deferred.make<void>();
    const runId = yield* f
      .boot(({ start }) => Effect.tap(start(), () => Deferred.await(checking)), {
        runCheck: () => Effect.andThen(Deferred.succeed(checking, undefined), Effect.never),
      })
      .pipe(ticking);
    yield* f.bootLive(({ asked, pick, ended }) =>
      Effect.gen(function* () {
        const cut = yield* asked(runId, "review-r1-1");
        assert.deepStrictEqual(cut.choices, ["recheck", "revise", "reject"]);
        assert.deepInclude(cut.data.review.checks[0]!, { label: "Didn't finish", status: "warn" });
        assert.deepStrictEqual([f.runs(), f.steps().includes("critic-r1-a1")], [0, false]);
        yield* pick(runId, "review-r1-1", "recheck");
        const rechecked = yield* asked(runId, "review-r1-2");
        assert.deepStrictEqual(rechecked.choices, ["approve", "revise", "reject"]);
        assert.deepStrictEqual([f.runs(), f.steps().at(-1)], [1, "critic-r1-a2"]);
        assert.deepStrictEqual(f.starts.at(-1)!.model?.options, [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "high" },
        ]);

        // The check the owner accepted is not the one in the project any more.
        f.put("checks/run.mjs", "process.exit(0)");
        yield* pick(runId, "review-r1-2", "approve");
        const { status, detail } = yield* ended(runId);
        assert.strictEqual(status, "stopped");
        assert.include(detail ?? "", "Nothing was delivered. The check files changed");
        assert.strictEqual(f.read("posts/a.md"), "a original");
        assert.isTrue(f.archived(runId));
      }),
    );
  }),
);

mission("only a maker that is neither paused nor retired gets work", (f) =>
  f.bootLive(({ start, pick, ended }) =>
    Effect.gen(function* () {
      f.pause("artist", true);
      f.script["coordinator-1"] = () => ({ action: "ask_human", brief: "Which?", reason: "" });
      f.script["coordinator-2"] = () => {
        f.pause("writer", true);
        return { action: "delegate", targetBot: "writer", brief: "Go", reason: "" };
      };
      const runId = yield* start();
      yield* pick(runId, "clarify-1", "answer");
      assert.include((yield* ended(runId)).detail ?? "", "writer was paused or retired");
      assert.deepStrictEqual(f.steps(), ["coordinator-1", "coordinator-2"]);
      assert.include(f.starts[0]!.prompt, '"writer"');
      assert.notInclude(f.starts[0]!.prompt, '"artist"');
      assert.include(f.starts[1]!.prompt, "Fix it");
    }),
  ),
);

mission("a launch that failed asks again who may work before it is tried again", (f) =>
  f
    .boot(({ live, start, asked }) =>
      Effect.gen(function* () {
        const pausedOver = (runId: string, reason: string) =>
          live.waitFor(runId, (run) => run.status === "paused" && !!run.detail?.includes(reason));
        const move = (from: string, to: string) =>
          NodeFS.renameSync(`${f.root}/${from}`, `${f.root}/${to}`);
        f.draft(1, {});
        f.failing.add("coordinator-1");
        const routed = yield* start("routed");
        yield* pausedOver(routed, "Busy.");
        f.pause("artist", true);
        yield* live.resume(routed);
        yield* asked(routed, "review-r1-1");
        assert.notInclude(f.starts[0]!.prompt, '"artist"');
        for (const [key, leave, comeBack] of [
          ["pause", () => f.pause("writer", true), () => f.pause("writer", false)],
          ["retire", () => move("team/writer", "gone"), () => move("gone", "team/writer")],
        ] as const) {
          const mine = () => f.starts.filter(({ origin }) => origin.runId === runId).length;
          f.failing.add("maker-r1");
          const runId = yield* start(key);
          yield* pausedOver(runId, "Busy.");
          leave();
          yield* live.resume(runId);
          yield* pausedOver(runId, "writer is paused or retired");
          assert.strictEqual(mine(), 1);
          comeBack();
          yield* live.resume(runId);
          yield* asked(runId, "review-r1-1");
          assert.strictEqual(mine(), 2);
        }
      }),
    )
    .pipe(ticking),
);

mission("a bot's link stays on the mission that started last, whatever order they end in", (f) =>
  f
    .boot(({ live, start, asked }) =>
      Effect.gen(function* () {
        f.draft(1, {});
        const pointer = () => JSON.parse(f.read("team/writer/thread.json")!);
        const past = () => pointer().history.map((one: { threadId: string }) => one.threadId);
        const finish = yield* Deferred.make<void>();
        f.script["coordinator-1"] = (runId) => {
          if (f.working.size === 0) f.working.set(runId, Deferred.await(finish));
          return { action: "delegate", targetBot: "writer", brief: "Go", reason: "" };
        };
        const older = yield* start("older");
        yield* live.waitFor(older, (run) => run.detail === "agent maker-r1");
        const newer = yield* start("newer");
        yield* asked(newer, "review-r1-1");
        yield* Deferred.succeed(finish, undefined);
        yield* asked(older, "review-r1-1");
        assert.strictEqual(pointer().current, `maker-r1:${newer}`);
        assert.deepStrictEqual(past(), [`maker-r1:${older}`]);

        const link = (threadId: string, startedAt: string) =>
          linkBotThread(f.root, "writer", {
            threadId,
            startedAt,
            environmentId: "env",
            runId: "r",
            updatedAt: "2099-01-09T00:00:00.000Z",
          });
        const days = [3, 1, 4, 2].map((day) => `2099-01-0${day}T00:00:00.000Z`);
        yield* Effect.forEach([...days, days[0]!], (day) => link(day, day), {
          concurrency: "unbounded",
        });
        assert.strictEqual(pointer().current, days[2]);
        assert.sameMembers(
          past(),
          [older, newer].map((id) => `maker-r1:${id}`).concat(days[0]!, days[1]!, days[3]!),
        );
      }),
    )
    .pipe(ticking),
);

mission("a paused maker is not sent back to work, and nothing to do ends cleanly", (f) =>
  f
    .boot(({ start, asked, pick, ended }) =>
      Effect.gen(function* () {
        f.draft(1, {});
        const runId = yield* start();
        const card = yield* asked(runId, "review-r1-1");
        assert.deepStrictEqual(card.choices, ["revise", "reject"]);
        assert.deepInclude(card.data.review.checks[0]!, { label: "Didn't run", status: "fail" });
        f.pause("writer", true);
        yield* pick(runId, "review-r1-1", "revise");
        const again = yield* asked(runId, "review-r1-2");
        assert.include(again.data.review.summary, "writer is paused or retired");
        f.script["coordinator-1"] = () => ({ action: "noop", brief: "", reason: "Already done" });
        const { status, result } = yield* ended(yield* start("noop"));
        assert.deepStrictEqual(
          [status, result],
          ["completed", { summary: "Already done", files: [] }],
        );
        assert.deepStrictEqual(f.steps(), ["coordinator-1", "maker-r1", "coordinator-1"]);
      }),
    )
    .pipe(ticking),
);

mission("rejecting, a fifth revision, silence and a cancel all archive the draft", (f) =>
  f
    .boot(({ live, start, asked, pick, ended, cleaned }) =>
      Effect.gen(function* () {
        const kept = (runId: string, detail: string | null, says: string) => {
          assert.include(detail ?? "", says);
          assert.isTrue(f.archived(runId));
          assert.strictEqual(f.read("posts/a.md"), "a original");
        };
        for (const round of [1, 2, 3, 4, 5]) f.draft(round, {});
        const rejected = yield* start("reject");
        yield* pick(rejected, "review-r1-1", "reject");
        kept(rejected, (yield* ended(rejected)).detail, "You rejected the draft.");

        const revised = yield* start("revise");
        for (const round of [1, 2, 3, 4, 5]) yield* pick(revised, `review-r${round}-1`, "revise");
        kept(revised, (yield* ended(revised)).detail, "ended after 5 drafts");
        assert.isFalse(f.steps().includes("maker-r6"));

        const cancelled = yield* start("cancel");
        yield* asked(cancelled, "review-r1-1");
        yield* live.cancel(cancelled);
        yield* cleaned(cancelled);
        kept(cancelled, "", "");

        const silent = yield* start("silent");
        yield* asked(silent, "review-r1-1");
        assert.strictEqual(yield* f.expireQuestion(silent), 7);
        yield* live.sweep;
        kept(silent, (yield* ended(silent)).detail, "Nobody answered the review");
      }),
    )
    .pipe(ticking),
);

mission("a result recorded just before a restart stands, and can't be rechecked", (f) =>
  Effect.gen(function* () {
    f.draft(1, { "a.md": "a new" });
    for (const [outcome, exitCode, label] of [
      ["failed", 3, "Command failed"],
      ["check_files_changed", null, "Didn't run: check files changed"],
    ] as const) {
      const recorded = yield* Deferred.make<void>();
      const checked = { outcome, exitCode, mode: "scoped_copy", detail: "", draftDigest: "" };
      const runId = yield* f
        .boot(
          ({ start }) => Effect.tap(start(outcome), () => Deferred.await(recorded)),
          { runCheck: () => Effect.succeed({ ...checked, mode: "scoped_copy" }) },
          {
            // The row is written, and the server goes down before the step's own result is.
            record: (row) =>
              f.realAudits
                .record(row)
                .pipe(
                  Effect.andThen(
                    row.role === "cli"
                      ? Effect.andThen(Deferred.succeed(recorded, undefined), Effect.never)
                      : Effect.void,
                  ),
                ),
          },
        )
        .pipe(ticking);
      yield* f.bootLive(({ asked, pick }) =>
        Effect.gen(function* () {
          const card = yield* asked(runId, "review-r1-1");
          assert.deepStrictEqual(card.choices, ["revise", "reject"]);
          assert.deepInclude(card.data.review.checks[0]!, { label, status: "fail" });
          const refused = yield* Effect.flip(pick(runId, "review-r1-1", "recheck"));
          assert.include(refused.message, "can't be chosen now");
          const row = (yield* f.realAudits.listForRun(runId).pipe(Effect.orDie)).at(-1);
          assert.deepStrictEqual([row?.role, row?.exitCode, f.runs()], ["cli", exitCode, 0]);
        }),
      );
    }
  }),
);

mission("a delivery that loses what allowed it halfway is undone", (f) =>
  Effect.gen(function* () {
    const inProject = () => [f.read("posts/a.md"), f.read("posts/b.md")];
    /** Lets the first file through, then does `next` before the second. */
    const halfway =
      (seen: Array<unknown>, next: Effect.Effect<unknown, RoomDomainError>) =>
      (...input: Parameters<Host["deliveryProblem"]>) =>
        Effect.suspend(() => {
          const [a, b] = inProject();
          if (a !== "a new" || b !== null) return Effect.void;
          seen.push([a, b]);
          return next;
        }).pipe(Effect.andThen(f.realHost.deliveryProblem(...input)));
    const unreadable = Effect.fail(
      new RoomDomainError({ problem: "Could not read who approved." }),
    );
    const others = { projectId: "p:2", workspaceRoot: `${f.root}/posts` } as never;
    const revoke = Effect.flatMap(DateTime.now, (revokedAt) =>
      f.sessions.revoke({ sessionId: AuthSessionId.make("owner"), revokedAt }),
    ).pipe(Effect.orDie);
    for (const round of [1, 2]) f.draft(round, { "a.md": "a new", "b.md": "b new" });
    const untouched = (runId: string) => {
      assert.deepStrictEqual(inProject(), ["a original", null]);
      assert.isTrue(f.archived(runId));
    };
    for (const [key, lost] of [
      ["cancel", null],
      ["all lost", "%"],
      ["maker lost", "maker-r2"],
    ] as const) {
      const runId = yield* f.bootLive(
        ({ live, start, pick, cleaned }) =>
          Effect.gen(function* () {
            const runId = yield* start(key);
            const round = lost === null ? 1 : 2;
            if (round === 2) yield* pick(runId, "review-r1-1", "revise");
            yield* pick(runId, `review-r${round}-1`, "approve");
            const paused = yield* live.waitFor(runId, (run) => run.status === "paused");
            assert.include(paused.detail ?? "", "Could not read who approved.");
            assert.deepStrictEqual(inProject(), ["a new", null]);
            if (lost !== null) return runId;
            yield* live.cancel(runId);
            yield* cleaned(runId);
            untouched(runId);
            return runId;
          }),
        { deliveryProblem: halfway([], unreadable) },
      );
      if (lost === null) continue;
      // The server comes back without records it needs, so nothing but the rollback may go on.
      yield* f.forgetAudits(lost);
      const left = yield* f.realAudits.listForRun(runId).pipe(Effect.orDie);
      assert.strictEqual(
        left.some(({ stepName }) => stepName === "maker-r1"),
        lost === "maker-r2",
      );
      yield* f.bootLive(({ live, ended }) =>
        Effect.gen(function* () {
          yield* live.resume(runId);
          const { status, detail } = yield* ended(runId);
          assert.strictEqual(status, "stopped");
          assert.include(detail ?? "", "There is no record of a passing check");
          untouched(runId);
        }),
      );
    }
    for (const [key, next, says] of [
      ["nested", Effect.sync(() => f.projects.push(others)), "another project"],
      ["revoke", revoke, "the approving device lost its permission"],
    ] as const) {
      const seen: Array<unknown> = [];
      yield* f.bootLive(
        ({ asked, start, pick, ended }) =>
          Effect.gen(function* () {
            const runId = yield* start(key);
            if (key === "nested") {
              yield* asked(runId, "review-r1-1");
              f.projects.push(others);
              yield* pick(runId, "review-r1-1", "approve");
              const { summary } = (yield* asked(runId, "review-r1-2")).data.review;
              assert.include(summary, "belongs to another project");
              assert.deepStrictEqual(inProject(), ["a original", null]);
              f.projects.pop();
            }
            yield* pick(runId, key === "nested" ? "review-r1-2" : "review-r1-1", "approve");
            const { status, detail } = yield* ended(runId);
            assert.strictEqual(status, "stopped");
            assert.include(detail ?? "", "The delivery was undone");
            assert.include(detail ?? "", says);
            assert.deepStrictEqual(seen, [["a new", null]]);
            untouched(runId);
          }),
        { deliveryProblem: halfway(seen, next) },
      );
      if (key === "nested") f.projects.pop();
    }
  }),
);
