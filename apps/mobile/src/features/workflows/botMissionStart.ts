import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type {
  BotTeamVerification,
  WorkflowStartInput,
  WorkflowStartResult,
} from "@t3tools/contracts/workflow";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

interface BotMissionDraft {
  readonly project: ScopedProjectRef | null;
  readonly prompt: string;
  /** Kept from the first send until the draft changes, so sending again never starts a second run. */
  readonly idempotencyKey: string | null;
  readonly sending: boolean;
  readonly error: string | null;
}
const EMPTY: BotMissionDraft = {
  project: null,
  prompt: "",
  idempotencyKey: null,
  sending: false,
  error: null,
};

/** Outlives the sheet, which a swipe can close mid-sentence or mid-send. */
export const botMissionDraftAtom = Atom.make(EMPTY).pipe(Atom.keepAlive);

export function editBotMission(
  registry: AtomRegistry.AtomRegistry,
  change: Partial<Pick<BotMissionDraft, "project" | "prompt">>,
) {
  const draft = registry.get(botMissionDraftAtom);
  const next = { ...draft, ...change };
  // Tapping the picked project again changes nothing, so an unconfirmed send must keep its key.
  if (draft.sending || Equal.equals(next, draft)) return;
  registry.set(botMissionDraftAtom, { ...next, idempotencyKey: null, error: null });
}

/** Sends the draft. Returns the run it started, or null with the reason left on the draft. */
export async function startBotMission(
  registry: AtomRegistry.AtomRegistry,
  newKey: () => string,
  send: (target: {
    readonly environmentId: ScopedProjectRef["environmentId"];
    readonly input: WorkflowStartInput;
  }) => Promise<AtomCommandResult<WorkflowStartResult, unknown>>,
  resolve?: MessageResolver,
) {
  const draft = registry.get(botMissionDraftAtom);
  const prompt = draft.prompt.trim();
  // Two taps can land before a render, so the guard reads the stored draft.
  if (draft.sending || draft.project === null || prompt === "") return null;
  const { environmentId, projectId } = draft.project;
  const idempotencyKey = draft.idempotencyKey ?? newKey();
  const sent = { ...draft, idempotencyKey, error: null };
  registry.set(botMissionDraftAtom, { ...sent, sending: true });
  const result = await send({ environmentId, input: { projectId, prompt, idempotencyKey } });
  if (result._tag === "Success") {
    registry.set(botMissionDraftAtom, EMPTY);
    return { environmentId, runId: result.value.runId };
  }
  const resolveMessage = resolve ?? mSource;
  const error = isAtomCommandOutcomeUnknown(result)
    ? resolveMessage(
        msg("Couldn't confirm before the connection dropped. Start it again: it won't run twice."),
      )
    : atomCommandFailureMessage(result, resolve);
  registry.set(botMissionDraftAtom, { ...sent, sending: false, error });
  return null;
}

/** Why this team can't take a mission, or null when it can. The server checks again. */
export function botTeamProblem(
  team: BotTeamVerification,
  resolve: MessageResolver = mSource,
): string | null {
  switch (team.status) {
    case "none":
      return resolve(
        msg("This project has no accepted bot team. Accept one in its setup chat first."),
      );
    case "changed":
      return [
        resolve(msg("The bot team changed since it was accepted. Review it in Setup.")),
        ...team.reasons,
      ]
        .join(" ")
        .trim();
    case "accepted":
      return null;
  }
}
