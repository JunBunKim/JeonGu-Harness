import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import * as Answers from "./workflowRunAnswers";

const command = serverEnvironment.answerWorkflowQuestion;
const access = Atom.family((id: EnvironmentId) => {
  const registration = connectionAtomRuntime
    .atom(Answers.workflowAnswerRegistration(id))
    .pipe(Atom.setIdleTTL(5 * 60_000));
  return Answers.workflowAnswerAccess((get) => {
    const state = get(environmentCatalog.stateAtom(id));
    const registered = get(registration);
    const transport = get(environmentSession.transportSessionAtom(id));
    return {
      // Live streams stay waiting between emissions. Only the current session can authorize a retry.
      transport: transport._tag === "Success" ? Option.getOrNull(transport.value) : null,
      registration: registered._tag === "Success" ? registered.value : null,
      raw: get(environmentSession.sessionStateAtom(id)),
      entry: get(environmentCatalog.catalogValueAtom).entries.get(id),
      target: Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)))?.target,
      permitted: get(command.permissionAtom(id)),
      blocked: AsyncResult.getOrElse(state, () => null)?.phase === "blocked",
    };
  }).pipe(Atom.setIdleTTL(5 * 60_000));
});

const answers = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((runId: string) => {
    const run = { environmentId, input: { runId } };
    const options = { reportFailure: false };
    return Answers.workflowRunAnswers(
      environmentId,
      runId,
      access(environmentId),
      uuidv4,
      (registry, input) => runAtomCommand(registry, command, { environmentId, input }, options),
      (registry) => runAtomCommand(registry, serverEnvironment.readWorkflowRun, run, options),
      (registry) => {
        registry.refresh(serverEnvironment.workflowsLive({ environmentId, input: {} }));
        registry.refresh(serverEnvironment.workflowRun(run));
      },
    );
  }),
);

export function useWorkflowRunAnswers(environmentId: EnvironmentId, runId: string) {
  return useAtomValue(answers(environmentId)(runId));
}
