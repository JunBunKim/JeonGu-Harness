import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

export const JeonguGovernanceMode = Schema.Literals(["guarded", "direct"]);
export type JeonguGovernanceMode = typeof JeonguGovernanceMode.Type;

export const JeonguModeState = Schema.Struct({
  threadId: ThreadId,
  stickyGovernance: JeonguGovernanceMode,
  oneShotGovernance: Schema.NullOr(JeonguGovernanceMode),
  interrogate: Schema.Boolean,
});
export type JeonguModeState = typeof JeonguModeState.Type;

export const JeonguModeGetInput = Schema.Struct({
  threadId: ThreadId,
});

export const JeonguModeSetInput = Schema.Struct({
  threadId: ThreadId,
  stickyGovernance: Schema.optionalKey(JeonguGovernanceMode),
  oneShotGovernance: Schema.optionalKey(Schema.NullOr(JeonguGovernanceMode)),
});
export type JeonguModeSetInput = typeof JeonguModeSetInput.Type;

const JEONGU_MODE_FAILURE_MESSAGES = {
  store_failed: "Could not read or update JeonGu mode state.",
} as const;

export class JeonguModeError extends Schema.TaggedError<JeonguModeError>()("JeonguModeError", {
  reason: Schema.Literals(
    Object.keys(JEONGU_MODE_FAILURE_MESSAGES) as Array<keyof typeof JEONGU_MODE_FAILURE_MESSAGES>,
  ),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return JEONGU_MODE_FAILURE_MESSAGES[this.reason];
  }
}
