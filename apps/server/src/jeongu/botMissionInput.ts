import { BotTeamCheckFile, BotTeamSettings } from "@t3tools/contracts/workflow";
import * as Schema from "effect/Schema";

/** What a mission starts with and keeps to its end, whatever happens to the team meanwhile. */
export const BotMission = Schema.Struct({
  environmentId: Schema.String,
  projectId: Schema.String,
  /** The project's real folder, with links resolved. */
  projectRoot: Schema.String,
  canonicalProjectRoot: Schema.String,
  prompt: Schema.String,
  settings: BotTeamSettings,
  /** As they were when the mission started. */
  checkFiles: Schema.Array(BotTeamCheckFile),
  roomContext: Schema.optional(Schema.Array(Schema.Json)),
});
export type BotMission = typeof BotMission.Type;
