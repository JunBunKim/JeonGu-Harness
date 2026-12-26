import { submitProposalAnswer } from "@t3tools/client-runtime/proposal-card";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ProposalCardAnswerInput } from "@t3tools/contracts/proposalCard";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { M } from "gt-i18n";

export type ProposalAnswer = ProposalCardAnswerInput["answer"];
const IDLE = { submitting: false, error: null as string | null };
const IDLE_ATOM = Atom.make(IDLE).pipe(Atom.keepAlive);
// Timeline cells recycle on scroll; per-card state keeps unconfirmed drop notices visible.
const answerStateAtom = Atom.family((_key: string) => Atom.make(IDLE).pipe(Atom.keepAlive));

export const proposalAnswerStateAtom = (
  environmentId: EnvironmentId,
  turnItemId: TurnItemId,
  isInherited: boolean,
) => (isInherited ? IDLE_ATOM : answerStateAtom(`${environmentId}:${turnItemId}`));

export const proposalRowIds = (id: string) =>
  [`proposal-card:${id}`, `proposal-body:${id}`] as const;
export const proposalExpandedIds = (id: string, rows: ReadonlySet<string>) =>
  proposalRowIds(id).filter((key) => rows.has(key));

const noopSendNote = async () => undefined;

/** Sends one press for any card that a person answers, and keeps its error with the card. */
export async function runCardAnswer(
  registry: AtomRegistry.AtomRegistry,
  stateAtom: Atom.Writable<typeof IDLE>,
  allowed: boolean,
  send: () => Promise<AtomCommandResult<unknown, unknown>>,
  resolve?: M,
): Promise<boolean> {
  if (!allowed || stateAtom === IDLE_ATOM || registry.get(stateAtom).submitting) return false;
  registry.set(stateAtom, { submitting: true, error: null });
  let next: typeof IDLE = IDLE;
  try {
    const failure = await submitProposalAnswer({
      answer: send,
      note: null,
      sendNote: noopSendNote,
      ...(resolve === undefined ? {} : { resolve }),
    });
    next = failure === null ? IDLE : { submitting: false, error: failure };
  } finally {
    registry.set(stateAtom, next);
  }
  return true;
}

export const runProposalCardAnswer = (
  registry: AtomRegistry.AtomRegistry,
  stateAtom: Atom.Writable<typeof IDLE>,
  allowed: boolean,
  send: (commandId: CommandId) => Promise<AtomCommandResult<unknown, unknown>>,
  createId: () => string,
  resolve?: M,
) => runCardAnswer(registry, stateAtom, allowed, () => send(CommandId.make(createId())), resolve);
