import type { WorkflowAnswerInput, WorkflowAnswerResult } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Workflows from "./Workflows.ts";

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
        readonly answeredBy: { readonly label: Effect.Effect<string>; readonly sessionId: string };
      },
    ) => Effect.Effect<WorkflowAnswerResult, Workflows.WorkflowInputError>;
    readonly rehashQuestion: (input: {
      readonly runId: string;
      readonly name: string;
      readonly answeredBy: { readonly label: string; readonly sessionId: string };
    }) => Effect.Effect<{ readonly revisionHash: string }, Workflows.WorkflowInputError>;
  }
>()("t3/workflows/HumanWorkflowApprovals") {}

export const layer = Layer.effect(
  HumanWorkflowApprovals,
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    return HumanWorkflowApprovals.of({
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
          Effect.map(input.answeredBy.label, (label) => ({ label, sessionId })),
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
