import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { teamState } from "../../../../packages/client-runtime/src/botTeam.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import { tags, workflow } from "./workflow.ts";
import { agent } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";

const teamAgentWorkflow = workflow(
  "bot-team-working-probe",
  { version: 1, payload: Schema.Struct({}), returns: Schema.String },
  () =>
    Effect.gen(function* () {
      yield* tags(["bot-team", "bot:coordinator", "bot:shot-reviewer", "now:shot-reviewer"]);
      const reviewed = yield* agent("review", { brief: "Check the shot.", project: "p1" });
      return reviewed.value;
    }),
);

it.effect(
  "a real agent() wait lists status=waiting, detail=agent review and maps to teamState working",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-working-" });
      const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
      yield* Effect.provide(
        Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
          Effect.andThen(WorkflowRunTagsMigration),
          Effect.andThen(WorkflowMailSenderMigration),
          Effect.andThen(WorkflowPoolsMigration),
          Effect.andThen(WorkflowRunSubjectMigration),
          Effect.andThen(WorkflowOpenedRunReceiptsMigration),
          Effect.andThen(WorkflowRunTagIndexMigration),
          Effect.andThen(WorkflowRunResultPreviewsMigration),
          Effect.andThen(WorkflowStepMessageMigration),
        ),
        database,
      );

      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const agentsLayer = Layer.succeed(
        WorkflowAgents,
        WorkflowAgents.of({
          start: (input) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return {
                threadId: "thread-1",
                turnId: input.key,
              };
            }),
          result: () =>
            Effect.gen(function* () {
              yield* Deferred.await(release);
              return {
                ending: "completed" as const,
                detail: "done",
                reply: "done",
              };
            }),
          interrupt: () => Effect.succeed("stopped" as const),
          humanWaitIntervals: () => Effect.succeed([]),
        }),
      );

      const engineLayer = WorkflowEngine.layer([teamAgentWorkflow]).pipe(
        Layer.provide(agentsLayer),
        Layer.provide(Layer.succeed(WorkflowForge, WorkflowForge.of(unavailable))),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      );
      const clock = yield* Latch.make(true);

      const testBody = Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "bot-team-working-probe",
          {},
          { idempotencyKey: "probe-1" },
        );
        yield* Deferred.await(started);
        const active = yield* workflows.waitFor(
          run.runId,
          (item) => item.detail === "agent review",
        );
        const listed = (yield* workflows.list({})).find((item) => item.runId === run.runId);

        assert.isDefined(listed);
        assert.equal(active.status, "waiting");
        assert.equal(listed!.status, "waiting");
        assert.equal(listed!.detail, "agent review");
        assert.equal(listed!.endedAt, null);
        assert.deepEqual(teamState({ id: "shot-reviewer" }, [listed!], []), { state: "working" });
        assert.deepEqual(teamState({ id: "coordinator" }, [listed!], []), { state: "idle" });

        yield* Deferred.succeed(release, undefined);
        yield* workflows.waitFor(run.runId, (item) => item.status === "completed");
        const done = (yield* workflows.list({})).find((item) => item.runId === run.runId);
        assert.equal(done?.status, "completed");
        assert.deepEqual(teamState({ id: "shot-reviewer" }, [done!], []), { state: "idle" });
      });

      yield* Effect.raceFirst(
        Effect.scoped(Effect.provide(testBody, engineLayer)),
        Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
