import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import { WorkflowRolePolicyStore } from "../jeongu/workflowRolePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const thread = Thread.ref("atomic");
const original = `native:codex:${thread}`;
const finish = Story.emit(Provider.turnCompleted(thread));
const send = (text: string) => Story.when(Thread.send(thread, text));
const rollovers = (count: number) =>
  Story.projection(thread, (p) => {
    assert.lengthOf(p.contextHandoffs, count);
    assert.lengthOf(p.contextTransfers, count);
    const dividers = p.turnItems.filter((item) => item.type === "handoff");
    assert.lengthOf(dividers, count);
    assert.isTrue(dividers.every((item) => item.rollover !== undefined));
    if (count === 0) {
      assert.equal(p.providerThreads[0]?.nativeThreadRef?.nativeId, original);
      assert.isNull(p.runs.at(-1)?.startedAt);
    }
  });
const layerRolePolicies = WorkflowRolePolicyStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);
const story = (sql: SqlClient.SqlClient, name: string) =>
  Story.make({
    name,
    databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
    providers: { codex: { supportsFreshNativeThread: true, scriptResumeThread: true } },
    settings: { nativeContextRollover: true },
  });

it.effect.each(["retry", "exhaust"])(
  "rolls back an epoch insert failure after replacement load: %s",
  (mode) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER reject_epoch BEFORE INSERT ON jeongu_rollover_epochs
        WHEN NEW.new_native_thread_id LIKE '%:epoch-1'
        BEGIN SELECT RAISE(ABORT, 'injected epoch failure'); END`;
      yield* sql`CREATE TEMP TRIGGER reject_running AFTER UPDATE ON orchestration_v2_projection_runs
        WHEN NEW.status = 'running' AND EXISTS (SELECT 1 FROM jeongu_rollover_epochs WHERE trigger_tokens = 240000)
        BEGIN SELECT RAISE(ABORT, 'injected running failure'); END`;
      const highUsage = (usedTokens: number) =>
        Story.emit(Provider.contextUsage(thread, { usedTokens, maxTokens: 400000 }));
      const retry = mode === "retry";
      yield* story(sql, mode)(
        Story.runningTurn(thread, "One"),
        highUsage(retry ? 210000 : 240000),
        finish,
        send("Two"),
        rollovers(0),
        Story.events(thread, (events) =>
          assert.isFalse(events.some((e) => e.type.startsWith("context-"))),
        ),
        Story.runs(thread, ["completed", "starting"]),
        Story.advance(100),
        ...(retry
          ? [
              Story.turnStarts(thread, /Two/),
              highUsage(220000),
              finish,
              send("Three"),
              Story.turnStarts(thread, /Three/),
              finish,
              Story.runs(thread, ["completed", "completed", "completed"]),
              rollovers(2),
            ]
          : [
              ...[200, 400, 800].map(Story.advance),
              Story.runs(thread, ["completed", "failed"]),
              rollovers(0),
            ]),
      );
      const second = `${original}:epoch-2`;
      assert.deepEqual(
        yield* sql`SELECT epoch, previous_native_thread_id AS prev,
      new_native_thread_id AS next, trigger_tokens AS tokens FROM jeongu_rollover_epochs ORDER BY epoch`,
        retry
          ? [
              { epoch: 1, prev: original, next: second, tokens: 210000 },
              { epoch: 2, prev: second, next: `${original}:epoch-3`, tokens: 220000 },
            ]
          : [],
      );
      if (retry) return;
      yield* story(sql, "interrupt")(
        send("Retry"),
        Story.runs(thread, ["completed", "failed", "starting"]),
        Story.when(Thread.stop(thread)),
        Story.runs(thread, ["completed", "failed", "interrupted"]),
        rollovers(0),
      );
      yield* sql`DROP TRIGGER reject_epoch`;
      yield* sql`DROP TRIGGER reject_running`;
      yield* story(sql, "restart")(
        send("Resume"),
        Story.turnStarts(thread, /Resume/),
        finish,
        rollovers(1),
      );
      assert.deepEqual(yield* sql`SELECT epoch FROM jeongu_rollover_epochs`, [{ epoch: 1 }]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("recovers a failed resume without a rollover epoch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* story(sql, "generic")(
      Story.runningTurn(thread, "One"),
      finish,
      Story.emit(Provider.streamEnded(thread)),
      send("Two"),
      Story.call(Provider.resumeThread, { threadId: thread }),
      Story.fail(
        Provider.resumeThread,
        ({ driver }) =>
          new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail: "lost session" }),
      ),
      Story.turnStarts(thread, /Two/),
      finish,
      Story.projection(thread, (p) => assert.lengthOf(p.contextHandoffs, 1)),
    );
    assert.isEmpty(yield* sql`SELECT epoch FROM jeongu_rollover_epochs`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("briefs a setup consultation's agent and adds nothing to an ordinary turn", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-brief-" });
    const secret = `ghp_${"a1B2".repeat(9)}`;
    yield* fs.writeFileString(
      `${root}/decisions.md`,
      `Use ${secret}\n${secret} ${"-".repeat(20)} PAUSE all posting ${"x".repeat(200)}\n`,
    );
    const setup = Thread.ref("setup");
    yield* (yield* WorkflowRolePolicyStore).bindConsultation(setup, {
      projectId: ProjectId.make("project"),
      canonicalRoot: root,
      allowAdvisoryReadOnly: true,
    });
    const started = (thread: typeof setup, text: RegExp) => [
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Plan my team")),
      Story.call(Provider.startTurn, { threadId: thread, text }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
    ];
    const sql = yield* SqlClient.SqlClient;
    yield* story(sql, "setup-brief")(
      ...started(
        setup,
        /^<setup_architect>(?![\s\S]*1B2a1B2)[\s\S]*t3_propose_team_settings[\s\S]*PAUSE all posting[\s\S]*Plan my team$/,
      ),
      Story.projection(setup, ({ messages }) =>
        assert.deepEqual(
          messages.map(({ text }) => text),
          ["Plan my team"],
        ),
      ),
      ...started(Thread.ref("ordinary"), /^Plan my team$/),
    );
  }).pipe(Effect.scoped, Effect.provide(layerRolePolicies)),
);

it.effect("refuses to move a setup chat to a weaker provider before anything is saved", () =>
  Effect.gen(function* () {
    const store = yield* WorkflowRolePolicyStore;
    const sql = yield* SqlClient.SqlClient;
    const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-6" };
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const chats = (name: string) =>
      Story.make({
        name,
        databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
        defaultModel: claude,
        providers: { claude: { driver: "claudeAgent" }, codex: { driver: "codex" } },
      });
    const setup = Thread.ref("setup-switch");
    const consultation = { projectId: ProjectId.make("project"), canonicalRoot: "." };
    yield* store.bindConsultation(setup, { ...consultation, allowAdvisoryReadOnly: false });
    const runsOn = (thread: typeof setup, instanceId: string, runs: number) =>
      Story.projection(thread, (p) =>
        assert.deepEqual(
          [p.thread.providerInstanceId, p.thread.modelSelection.instanceId, p.runs.length],
          [instanceId, instanceId, runs],
        ),
      );
    const refused = Story.rejected("OrchestratorDispatchError", /read-only/);
    const ordinary = Thread.ref("ordinary-switch");
    yield* chats("consent-missing")(
      Story.when(Thread.create(setup)),
      Story.when(Thread.setModel(setup, codex)),
      refused,
      Story.when(Thread.switchProvider(setup, codex)),
      refused,
      Story.when(Thread.send(setup, "Plan my team", { modelSelection: codex })),
      refused,
      runsOn(setup, "claude", 0),
      Story.when(Thread.create(ordinary)),
      Story.when(Thread.setModel(ordinary, codex)),
      runsOn(ordinary, "codex", 0),
    );
    yield* store.allowAdvisory(setup);
    yield* chats("consent-given")(
      Story.when(Thread.setModel(setup, codex)),
      runsOn(setup, "codex", 0),
    );
  }).pipe(Effect.provide(layerRolePolicies)),
);
