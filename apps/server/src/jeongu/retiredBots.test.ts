import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { refuseRetiredBots } from "./retiredBots.ts";

const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect("knows a project's old team script by its folder, renamed or archived", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const verdict = (workflow: string) =>
      refuseRetiredBots(workflow).pipe(
        Effect.match({ onFailure: (error) => error.message, onSuccess: () => "may start" }),
      );
    const team = "my-site-team is an old bot team script, and JeonGu no longer starts those.";
    const projectId = ProjectId.make("project-site");
    const at = "2026-12-25T00:00:00.000Z";
    const event = {
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    } as const;

    assert.equal(yield* verdict("my-site-team"), "may start");
    yield* projects.apply({
      ...event,
      sequence: 1,
      eventId: EventId.make("event-created"),
      type: "project.created",
      payload: {
        projectId,
        title: "Renamed in the app",
        workspaceRoot: "C:\\Work\\My Site\\",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    assert.equal(yield* verdict("my-site-team"), team);
    assert.equal(yield* verdict("project-team"), "may start");
    yield* projects.apply({
      ...event,
      sequence: 2,
      eventId: EventId.make("event-archived"),
      type: "project.meta-updated",
      payload: { projectId, archivedAt: at, updatedAt: at },
    });
    assert.equal(yield* verdict("my-site-team"), team);
    assert.equal(yield* verdict("renamed-in-the-app-team"), "may start");
    yield* projects.apply({
      ...event,
      sequence: 3,
      eventId: EventId.make("event-moved"),
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot: "D:\\", updatedAt: at },
    });
    assert.include(yield* verdict("project-team"), "old bot team script");
    assert.include(yield* verdict("jeongu-bot-mission"), "was the bot job");
  }).pipe(Effect.provide(projectStoreLayer)),
);
