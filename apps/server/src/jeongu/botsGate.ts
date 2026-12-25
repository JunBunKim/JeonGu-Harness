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
 * Fails while bots are off when `workflow` is the bot team of a project here, archived ones
 * included. A team's file says nowhere that it is one, so only its name tells.
 */
export const requireBotsOnForTeam = Effect.fn("botsGate.requireBotsOnForTeam")(function* (
  workflow: string,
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
    yield* yield* makeRequireBotsOn;
  }
});
