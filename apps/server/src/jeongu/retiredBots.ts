// Bots are gone, but the scripts and runs they left behind are not. Nothing here can start one.
// oxlint-disable effecttsgo/node-builtin-import -- a project's folder name says which old team script was its own.
import * as NodePath from "node:path";
import { newProjectFolderName } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { WorkflowInputError } from "../workflows/Workflows.ts";

/** The job bots ran, built into the app. Its runs stay readable and nothing else takes its name. */
export const isRetiredBotJob = (workflow: string) => workflow === "jeongu-bot-mission";

const teamWorkflowOf = (workspaceRoot: string) =>
  `${newProjectFolderName(NodePath.basename(workspaceRoot.replace(/[\\/]+$/, "")))}-team`;

/** Fails when `workflow` is the bot job, or the bot team script of a project here, archived or not. */
export const refuseRetiredBots = Effect.fn("retiredBots.refuse")(function* (workflow: string) {
  if (isRetiredBotJob(workflow)) {
    return yield* new WorkflowInputError({
      problem: `${workflow} was the bot job, and JeonGu no longer has bots.`,
    });
  }
  // A team's file says nowhere that it is one, so only its name tells.
  if (!workflow.endsWith("-team")) return;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const rows = yield* projects
    .list({})
    .pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowInputError({ problem: "Could not read which projects had bots.", cause }),
      ),
    );
  if (rows.some((row) => teamWorkflowOf(row.workspaceRoot) === workflow)) {
    return yield* new WorkflowInputError({
      problem: `${workflow} is an old bot team script, and JeonGu no longer starts those.`,
    });
  }
});

/** What the engine asks before any start, whatever it came from. The runtime sets it. */
export const MayStart = Context.Reference<
  (workflow: string) => Effect.Effect<void, WorkflowInputError>
>("t3/jeongu/retiredBots/MayStart", { defaultValue: () => () => Effect.void });

const RETIRED_HELPERS = [
  "CoordinatorRouteSchema",
  "CriticVerdictSchema",
  "WorkflowTeamError",
  "archiveRejectedStagingRun",
  "bindWarmMakerThread",
  "buildCoordinatorLaunch",
  "buildWarmMakerStep",
  "promoteStagedReviewOutputs",
  "runGatedCritic",
];

/** Makes `t3` say what became of a bot helper a workflow file still asks it for. */
export const withRetiredHelpers = <T3 extends object>(t3: T3): T3 =>
  Object.defineProperties(
    t3,
    Object.fromEntries(
      RETIRED_HELPERS.map((name) => [
        name,
        {
          get: () => {
            throw new Error(
              `T3.${name} was for bots, which JeonGu no longer has. Take it out of this file.`,
            );
          },
        },
      ]),
    ),
  );
