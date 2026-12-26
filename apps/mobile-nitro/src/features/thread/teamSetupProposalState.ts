import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  buildTeamSetupAnswerInput,
  type TeamSetupProposalView,
} from "@t3tools/client-runtime/team-setup-proposal";
import type {
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { M } from "gt-i18n";

import { type proposalAnswerStateAtom, runCardAnswer } from "./proposalCardState.ts";

/** `view` is the card as it stands at the press: Bots or access can be lost after it was drawn. */
export function answerTeamSetupProposal(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly stateAtom: ReturnType<typeof proposalAnswerStateAtom>;
  readonly proposal: TeamSetupProposal;
  readonly action: WorkflowAnswerTeamSetupProposalInput["action"];
  readonly view: TeamSetupProposalView;
  readonly isConnected: boolean;
  readonly send: (
    input: WorkflowAnswerTeamSetupProposalInput,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly resolve?: M;
}): Promise<boolean> {
  const { proposal, action, view } = options;
  const closed = action === "accept" ? view.acceptDisabledReason : view.declineDisabledReason;
  return runCardAnswer(
    options.registry,
    options.stateAtom,
    options.isConnected && closed === null,
    () => options.send(buildTeamSetupAnswerInput(proposal, action)),
    options.resolve,
  );
}
