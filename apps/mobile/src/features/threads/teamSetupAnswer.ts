import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildTeamSetupAnswerInput,
  buildTeamSetupProposalView,
} from "@t3tools/client-runtime/team-setup-proposal";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export type TeamSetupAction = WorkflowAnswerTeamSetupProposalInput["action"];

interface AnswerState {
  readonly sending: TeamSetupAction | null;
  readonly error: string | null;
  /** What the server recorded, until the card itself says so. */
  readonly recorded: TeamSetupProposal["status"] | null;
}
const IDLE: AnswerState = { sending: null, error: null, recorded: null };

// The feed unmounts rows scrolled out of range, which must not drop a sent press or its error.
const answerStates = Atom.family((_key: string) => Atom.make(IDLE).pipe(Atom.keepAlive));
export const teamSetupAnswerAtom = (environmentId: EnvironmentId, proposal: TeamSetupProposal) =>
  answerStates(JSON.stringify([environmentId, proposal.proposalId]));

/** What the card shows now, with this device's own answer to it. */
export function teamSetupCardView(
  proposal: TeamSetupProposal,
  { error, recorded }: AnswerState,
  options: Parameters<typeof buildTeamSetupProposalView>[1] & { readonly isConnected: boolean },
) {
  const resolve = options.resolve ?? mSource;
  const status = proposal.status === "pending" ? (recorded ?? "pending") : proposal.status;
  const view = buildTeamSetupProposalView({ ...proposal, status }, options);
  const isOpen = status === "pending" && !view.isInherited;
  // Permission and settings are unknown while disconnected, so the connection is named instead.
  const offline = isOpen && !options.isConnected ? resolve(msg("Reconnect to answer.")) : null;
  return {
    ...view,
    canAnswer: offline === null && view.canAnswer,
    acceptDisabledReason: offline ?? view.acceptDisabledReason,
    declineDisabledReason: offline ?? view.declineDisabledReason,
    // A press can land although its reply was lost, so an answered card drops the error.
    error: isOpen ? error : null,
  };
}

export async function sendTeamSetupAnswer(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  proposal: TeamSetupProposal,
  action: TeamSetupAction,
  send: (
    input: WorkflowAnswerTeamSetupProposalInput,
  ) => Promise<AtomCommandResult<Pick<TeamSetupProposal, "status">, unknown>>,
  resolve?: MessageResolver,
) {
  const atom = teamSetupAnswerAtom(environmentId, proposal);
  // Two taps can land before a render, so the guard reads the stored state.
  const { sending, recorded } = registry.get(atom);
  if (sending !== null || recorded !== null || proposal.status !== "pending") return;
  registry.set(atom, { ...IDLE, sending: action });
  const result = await send(buildTeamSetupAnswerInput(proposal, action));
  const resolveMessage = resolve ?? mSource;
  registry.set(
    atom,
    result._tag === "Success"
      ? { ...IDLE, recorded: result.value.status }
      : {
          ...IDLE,
          error: isAtomCommandOutcomeUnknown(result)
            ? resolveMessage(
                msg(
                  "Couldn't confirm before the connection dropped. Check this card once reconnected.",
                ),
              )
            : atomCommandFailureMessage(result, resolve),
        },
  );
}
