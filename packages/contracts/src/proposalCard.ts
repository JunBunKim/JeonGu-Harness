import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";

/**
 * The user's answer to a proposal card. Plain `approve` is refused unless the server's live
 * check finds an accepted cross-family review (or a two-round split) for the card's exact hash;
 * `allowUnreviewed` is the explicit "Approve without accepted review" override.
 */
export const ProposalCardAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Literals(["approve", "request_changes"]),
  allowUnreviewed: Schema.optionalKey(Schema.Boolean),
});
export type ProposalCardAnswerInput = typeof ProposalCardAnswerInput.Type;

const PROPOSAL_CARD_FAILURE_MESSAGES = {
  load_failed: "Could not load the proposal.",
  not_found: "This proposal no longer exists.",
  already_answered: "This proposal was already answered.",
  review_not_accepted:
    "No accepted cross-family review covers this exact proposal now. Approve without accepted review to go ahead anyway.",
  record_failed: "Could not record your answer.",
} as const;

export class ProposalCardAnswerError extends Schema.TaggedError<ProposalCardAnswerError>()(
  "ProposalCardAnswerError",
  {
    reason: Schema.Literals(
      Object.keys(PROPOSAL_CARD_FAILURE_MESSAGES) as Array<
        keyof typeof PROPOSAL_CARD_FAILURE_MESSAGES
      >,
    ),
    /** For `review_not_accepted`: the gate code the live check found. */
    gateCode: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return PROPOSAL_CARD_FAILURE_MESSAGES[this.reason];
  }
}
