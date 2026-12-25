import * as Schema from "effect/Schema";

import { CommandId, IsoDateTime, ThreadId, TurnItemId } from "./baseSchemas.ts";

/**
 * The user's answer to a proposal card. Plain `approve` is refused unless the server's live
 * check finds an accepted cross-family review (or a two-round split) for the card's exact hash;
 * `allowUnreviewed` is retained only for wire compatibility and refused server-side. `close` ends
 * the wait without telling the agent; send it only to a server advertising `proposalTypedReplies`.
 */
export const ProposalCardAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Literals(["approve", "request_changes", "close"]),
  allowUnreviewed: Schema.optionalKey(Schema.Boolean),
  /** One per press, reused when the client resends it. Older clients send none. */
  commandId: Schema.optionalKey(CommandId),
});
export type ProposalCardAnswerInput = typeof ProposalCardAnswerInput.Type;

/**
 * Re-checks a pending card's review from its stored text, so a `REVIEW_RUNNING` card shows the
 * review's result once the child finishes. It never answers the card.
 */
export const ProposalCardRefreshInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
});
export type ProposalCardRefreshInput = typeof ProposalCardRefreshInput.Type;

/** The card's gate code after the refresh (a decided card keeps the code it was decided with). */
export const ProposalCardRefreshResult = Schema.Struct({
  gateCode: Schema.String,
});
export type ProposalCardRefreshResult = typeof ProposalCardRefreshResult.Type;

/** A pending proposal card in an open non-subagent thread that had a later human composer reply. */
export const StaleProposalCard = Schema.Struct({
  threadId: ThreadId,
  threadTitle: Schema.String,
  turnItemId: TurnItemId,
  cardTitle: Schema.String,
  startedAt: IsoDateTime,
});
export type StaleProposalCard = typeof StaleProposalCard.Type;

export const ProposalCardListStaleResult = Schema.Struct({
  items: Schema.Array(StaleProposalCard),
});
export type ProposalCardListStaleResult = typeof ProposalCardListStaleResult.Type;

const PROPOSAL_CARD_FAILURE_MESSAGES = {
  load_failed: "Could not load the proposal.",
  not_found: "This proposal no longer exists.",
  already_answered: "This proposal was already answered.",
  review_not_accepted:
    "No accepted cross-family review covers this exact proposal now. Complete a qualifying review before approving.",
  record_failed: "Could not record your answer.",
  not_allowed: "Only a message you send yourself can answer a proposal.",
  not_listening: "Something newer followed this proposal. Use its buttons to answer it.",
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
    /** The user-facing reason the server refused, when it says more than `reason`. */
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? PROPOSAL_CARD_FAILURE_MESSAGES[this.reason];
  }
}
