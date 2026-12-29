import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import { WorkflowRolePolicyStore } from "../jeongu/workflowRolePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const thread = Thread.ref("atomic");
const finish = Story.emit(Provider.turnCompleted(thread));
const send = (text: string) => Story.when(Thread.send(thread, text));
const layerRolePolicies = WorkflowRolePolicyStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
it.effect("recovers a failed resume in a fresh session", () =>
  Story.make({ name: "generic", providers: { codex: { scriptResumeThread: true } } })(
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
  ),
);

it.effect("refuses to move a setup chat to a weaker provider before anything is saved", () =>
  Effect.gen(function* () {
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
    // As the setup chat's own start saved it. A person could later turn the last field on.
    const saveRow = (agreed: boolean) =>
      sql`INSERT OR REPLACE INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at)
        VALUES (${setup}, ${`{"readOnly":true,"allowWorkflowControl":false,"setupConsultation":{"projectId":"project","canonicalRoot":".","allowAdvisoryReadOnly":${agreed}}}`}, '2026-12-24T00:00:00.000Z')`;
    yield* saveRow(false);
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
    yield* saveRow(true);
    yield* chats("consent-given")(
      Story.when(Thread.setModel(setup, codex)),
      runsOn(setup, "codex", 0),
    );
  }).pipe(Effect.provide(layerRolePolicies)),
);
