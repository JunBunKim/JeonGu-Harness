import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStartInput, WorkflowStartResult } from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { botMissionDraftAtom, editBotMission, startBotMission } from "./botMissionStart";

type Reply = AtomCommandResult<WorkflowStartResult, unknown>;

it("starts one mission however often it is sent, and a new one once the draft changes", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("env");
  const projectId = ProjectId.make("project");
  const sent: WorkflowStartInput[] = [];
  let keys = 0;
  const start = (reply: Promise<Reply>) =>
    startBotMission(
      registry,
      () => `key-${++keys}`,
      ({ input }) => {
        sent.push(input);
        return reply;
      },
    );
  const draft = () => registry.get(botMissionDraftAtom);
  editBotMission(registry, { project: { environmentId, projectId } });
  editBotMission(registry, { prompt: " Write a post " });

  const refusal = Promise.withResolvers<Reply>();
  const first = start(refusal.promise);
  expect(await start(refusal.promise)).toBeNull();
  editBotMission(registry, { prompt: "Changed while it was sending" });
  refusal.resolve(AsyncResult.failure(Cause.fail(new Error("Every maker is paused."))));
  expect(await first).toBeNull();
  expect(draft()).toMatchObject({ prompt: " Write a post ", error: "Every maker is paused." });

  const started = Promise.resolve(AsyncResult.success({ runId: "run" }));
  expect(await start(started)).toEqual({ environmentId, runId: "run" });
  expect(draft()).toMatchObject({ project: null, prompt: "", error: null });
  editBotMission(registry, { project: { environmentId, projectId }, prompt: "Write a post" });
  await start(started);
  const input = { projectId, prompt: "Write a post" };
  expect(sent).toEqual([
    { ...input, idempotencyKey: "key-1" },
    { ...input, idempotencyKey: "key-1" },
    { ...input, idempotencyKey: "key-2" },
  ]);
});
