import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { expectedProjectTeamWorkflowName, RoomDomainError } from "./workflowRoomLog.ts";

/** Builds the check every bot action that changes something runs first: it fails while bots are off. */
export const makeRequireBotsOn = Effect.map(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(
    Effect.mapError(
      (cause) => new RoomDomainError({ problem: "Could not read whether bots are on.", cause }),
    ),
    Effect.filterOrFail(
      ({ botsEnabled }) => botsEnabled,
      () =>
        new RoomDomainError({
          problem: "Bots are off on this server. Turn them on in its Settings → Labs → Bots.",
        }),
    ),
    Effect.asVoid,
  ),
);

/**
 * Runs `check` when `workflow` is the bot team of a project here, archived ones included. A team's
 * file says nowhere that it is one, so only its name tells.
 */
const forProjectTeam = Effect.fn("botsGate.forProjectTeam")(function* <R>(
  workflow: string,
  check: Effect.Effect<void, RoomDomainError, R>,
) {
  if (!workflow.endsWith("-team")) return;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const rows = yield* projects
    .list({})
    .pipe(
      Effect.mapError(
        (cause) =>
          new RoomDomainError({ problem: "Could not read which projects have bots.", cause }),
      ),
    );
  if (rows.some((row) => expectedProjectTeamWorkflowName(row.workspaceRoot) === workflow)) {
    yield* check;
  }
});

/** Fails while bots are off when `workflow` is the bot team of a project here. */
export const requireBotsOnForTeam = (workflow: string) =>
  forProjectTeam(workflow, Effect.flatten(makeRequireBotsOn));

/** Fails when `workflow` is the bot team script of a project here, whether bots are on or off. */
export const refuseProjectTeam = (workflow: string) => {
  const problem = `${workflow} is an old bot team script, and JeonGu no longer starts those.`;
  return forProjectTeam(workflow, Effect.fail(new RoomDomainError({ problem })));
};
