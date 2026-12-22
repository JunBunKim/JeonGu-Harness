import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";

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
