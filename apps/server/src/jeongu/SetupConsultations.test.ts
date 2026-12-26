import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SetupConsultations from "./SetupConsultations.ts";
import { type SetupConsultation, WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const projectId = ProjectId.make("p:main");
const provider = (driver: string, status = "authenticated") =>
  ({
    instanceId: driver,
    driver,
    enabled: true,
    installed: true,
    auth: { status },
  }) as unknown as ServerProvider;

const launched: Array<{
  readonly input: ThreadLaunch.ThreadLaunchInput;
  readonly policy: unknown;
  readonly consultation: SetupConsultation | undefined;
}> = [];
const layerLaunch = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const store = yield* WorkflowRolePolicyStore;
    const sql = yield* SqlClient.SqlClient;
    const launch = Effect.fnUntraced(function* (input: ThreadLaunch.ThreadLaunchInput) {
      const threadId = input.threadId!;
      const policy = yield* store.get(threadId);
      launched.push({ input, policy, consultation: yield* store.getConsultation(threadId) });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
        default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, ${projectId}, 't', 'x', 'auto', 'plan', 'now', 'now', '{}')`;
      return { threadId } as ThreadLaunch.ThreadLaunchResult;
    }, Effect.orDie);
    return { launch } as unknown as ThreadLaunch.ThreadLaunchService["Service"];
  }),
);
const layerFor = (providers: ReadonlyArray<ServerProvider>) =>
  SetupConsultations.layer.pipe(
    Layer.provide(layerLaunch),
    Layer.provide(
      stub(ProviderRegistry.ProviderRegistry, { getProviders: Effect.succeed(providers) }),
    ),
    Layer.provide(
      stub(WorkflowTeamSetup.WorkflowTeamSetup, {
        withWorkspace: (id, use) => use({ id, root: "C:/work/main" }),
      }),
    ),
    // Bots stay off: a chat that changes nothing needs no switch.
    Layer.provide(ServerSettings.layerTest({ botsEnabled: false })),
    Layer.provide(WorkflowRolePolicyStore.layer),
    Layer.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  );

it.effect("stores the read-only policy before the first turn, on Claude by default", () =>
  Effect.gen(function* () {
    launched.length = 0;
    const consultations = yield* SetupConsultations.SetupConsultations;
    const first = yield* consultations.start({ projectId, prompt: " Plan it " });
    const second = yield* consultations.start({ projectId });
    assert.notEqual(first.threadId, second.threadId);
    const [start, empty] = launched;
    assert.deepEqual(start?.policy, { readOnly: true, allowWorkflowControl: false });
    assert.deepEqual(start?.consultation, {
      projectId,
      canonicalRoot: "C:/work/main",
      allowAdvisoryReadOnly: false,
    });
    assert.equal(start?.input.modelSelection.instanceId, "claudeAgent");
    assert.equal(start?.input.initialMessage?.text, "Plan it");
    assert.isUndefined(empty?.input.initialMessage);

    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" };
    const weaker = { projectId, modelSelection: codex };
    yield* Effect.flip(consultations.start(weaker));
    assert.lengthOf(launched, 2);
    yield* consultations.start({ ...weaker, allowAdvisoryReadOnly: true });
    yield* consultations.allowAdvisory(first.threadId);

    const listed = yield* consultations.list(projectId);
    assert.lengthOf(listed, 3);
    const consent = (id: string) =>
      listed.find(({ threadId }) => threadId === id)?.allowAdvisoryReadOnly;
    assert.deepEqual([consent(first.threadId), consent(second.threadId)], [true, false]);
    assert.isEmpty(yield* consultations.list(ProjectId.make("p:other")));
  }).pipe(Effect.provide(layerFor([provider("codex"), provider("claudeAgent")]))),
);

it.effect("never falls back to a weaker provider when no Claude account is ready", () =>
  Effect.gen(function* () {
    const consultations = yield* SetupConsultations.SetupConsultations;
    const refused = yield* Effect.flip(consultations.start({ projectId }));
    assert.equal(refused._tag, "RoomDomainError");
  }).pipe(
    Effect.provide(layerFor([provider("codex"), provider("claudeAgent", "unauthenticated")])),
  ),
);
