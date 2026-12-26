import type { WorkflowAnswerInput, WorkflowAnswerResult } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SetupConsultations from "../jeongu/SetupConsultations.ts";
import * as TeamSetupProposals from "../jeongu/TeamSetupProposals.ts";
import * as Workflows from "./Workflows.ts";

/** `Act`, refused without a person's session. */
type ForPerson<Act> = Act extends (input: infer I) => Effect.Effect<infer A, infer E>
  ? (input: I, sessionId: string) => Effect.Effect<A, E | Workflows.WorkflowInputError>
  : never;

/** Records a human session answer; only `ws.ts` and `server.ts` import this. */
export class HumanWorkflowApprovals extends Context.Service<
  HumanWorkflowApprovals,
  {
    /**
     * Says what became of a `submission`. Without one, as from an older client, which takes any
     * reply to say that its answer counted, an answer that was not recorded fails.
     */
    readonly answer: (
      input: WorkflowAnswerInput & {
        readonly answeredBy: { readonly label: string; readonly sessionId: string };
      },
    ) => Effect.Effect<WorkflowAnswerResult, Workflows.WorkflowInputError>;
    readonly rehashQuestion: (input: {
      readonly runId: string;
      readonly name: string;
      readonly answeredBy: { readonly label: string; readonly sessionId: string };
    }) => Effect.Effect<{ readonly revisionHash: string }, Workflows.WorkflowInputError>;
    readonly startSetupConsultation: ForPerson<
      SetupConsultations.SetupConsultations["Service"]["start"]
    >;
    /** Records that the person accepts weaker read-only protection in one setup chat. */
    readonly allowSetupAdvisory: ForPerson<
      SetupConsultations.SetupConsultations["Service"]["allowAdvisory"]
    >;
    /** Accepting saves the proposed team and trusts its check command on this computer. */
    readonly answerTeamSetupProposal: ForPerson<
      TeamSetupProposals.TeamSetupProposals["Service"]["answerAsPerson"]
    >;
  }
>()("t3/workflows/HumanWorkflowApprovals") {}

const forPerson = <I, A, E>(name: string, act: (input: I) => Effect.Effect<A, E>) =>
  Effect.fn(`HumanWorkflowApprovals.${name}`)(function* (input: I, sessionId: string) {
    if (!sessionId.trim())
      return yield* new Workflows.WorkflowInputError({ problem: "Only a person can do this." });
    return yield* act(input);
  });

export const layer = Layer.effect(
  HumanWorkflowApprovals,
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const consultations = yield* SetupConsultations.SetupConsultations;
    const proposals = yield* TeamSetupProposals.TeamSetupProposals;
    return HumanWorkflowApprovals.of({
      startSetupConsultation: forPerson("startSetupConsultation", consultations.start),
      allowSetupAdvisory: forPerson("allowSetupAdvisory", consultations.allowAdvisory),
      answerTeamSetupProposal: forPerson("answerTeamSetupProposal", proposals.answerAsPerson),
      answer: Effect.fn("HumanWorkflowApprovals.answer")(function* (input) {
        const sessionId = input.answeredBy.sessionId.trim();
        if (!sessionId) {
          return yield* new Workflows.WorkflowInputError({
            problem: `HUMAN_ONLY_WAIT: "${input.name}" requires a human session.`,
          });
        }
        const disposition = yield* workflows.answer(
          input.runId,
          input.name,
          { choice: input.choice, ...(input.reason === undefined ? {} : { reason: input.reason }) },
          { label: input.answeredBy.label, sessionId },
          { revisionHash: input.revisionHash, submission: input.submission },
        );
        if (input.submission !== undefined) return { disposition };
        if (disposition === "not_open") {
          return yield* new Workflows.WorkflowInputError({
            problem: `Question "${input.name}" is not open.`,
          });
        }
        return undefined;
      }),
      rehashQuestion: Effect.fn("HumanWorkflowApprovals.rehashQuestion")(function* (input) {
        const sessionId = input.answeredBy.sessionId.trim();
        if (!sessionId) {
          return yield* new Workflows.WorkflowInputError({
            problem: `HUMAN_ONLY_WAIT: "${input.name}" requires a human session.`,
          });
        }
        return yield* workflows.rehashQuestion(input.runId, input.name, {
          label: input.answeredBy.label,
          sessionId,
        });
      }),
    });
  }),
);
