import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunDetail } from "@t3tools/contracts/workflow";
import { mSource, msg, type M } from "gt-i18n";

import { parseWorkflowReviewCardData } from "../workflows.ts";
import type { WorkCheck, WorkLink, WorkNode, WorkPhase } from "./graph.ts";
import { threadWorkKey } from "./sources.ts";
import { isoMs } from "./threadWork.ts";

type Step = WorkflowRunDetail["steps"][number];

const runPhase = (status: WorkflowRunDetail["run"]["status"]): WorkPhase => {
  switch (status) {
    case "stopped":
      return "failed";
    case "skipped":
      return "completed";
    default:
      return status;
  }
};

const stepPhase = (step: Step): WorkPhase => {
  if (step.status !== "running") return step.status;
  switch (step.kind) {
    case "queue":
      return "queued";
    case "wait":
    case "ask":
    case "sleep":
      return "waiting";
    case "step":
    case "agent":
      return "running";
  }
};

/**
 * A workflow run's steps as Work shows them. A step says how many times it was tried but keeps only
 * its latest state, so earlier tries are a gap. The one recorded dependency is a review's own list
 * of the steps that produced what it reviews; order and overlap are not one.
 */
export function workflowWorkNodes(
  environmentId: EnvironmentId,
  detail: WorkflowRunDetail,
  resolve: M = mSource,
): { readonly nodes: ReadonlyArray<WorkNode>; readonly links: ReadonlyArray<WorkLink> } {
  const { run, steps } = detail;
  const workflowKey = `workflow:${run.runId}`;
  const stepKey = (name: string) => `step:${run.runId}:${name}`;
  const questions = detail.questions ?? [];
  const reviews = questions.flatMap((question) => {
    const card = parseWorkflowReviewCardData(question.request);
    return card === null ? [] : [{ name: question.name, card }];
  });
  const checksOf = (step: Step): ReadonlyArray<WorkCheck> =>
    reviews.flatMap(({ name, card }) =>
      card.checks.flatMap((check, index) =>
        check.stepName !== step.name
          ? []
          : [
              {
                key: `${name}:${index}`,
                label: check.label,
                result:
                  check.status === "pass"
                    ? "passed"
                    : check.status === "fail"
                      ? "failed"
                      : "warned",
                scope: check.targetItemId ?? resolve(msg`Step ${{ name: step.name }}`),
                atMs: isoMs(step.endedAt),
                superseded: check.coverage === "earlier_version",
                independent: check.provenance !== "self_claim",
              } satisfies WorkCheck,
            ],
      ),
    );
  const base = {
    environmentId,
    providerInstanceId: null,
    driver: null,
    model: null,
    target: null,
    currentTask: null,
    questions: [],
    failure: null,
    failureClass: null,
    gaps: [],
    checks: [],
    runs: [],
    currentRunId: null,
    workflowStep: null,
    reportedDone: false,
  } satisfies Partial<WorkNode>;
  const nodes: WorkNode[] = [
    {
      ...base,
      key: workflowKey,
      parentKey: null,
      kind: "workflow",
      relation: "workflow_step",
      title: run.title,
      phase: runPhase(run.status),
      currentTask: run.detail,
      failure: run.status === "stopped" ? (run.detail ?? resolve(msg("Workflow stopped"))) : null,
      startedAtMs: isoMs(run.startedAt),
      endedAtMs: isoMs(run.endedAt),
      changedAtMs: isoMs(run.updatedAt),
    },
  ];
  const agents = new Set<string>();
  for (const step of steps) {
    const phase = stepPhase(step);
    const evidence = {
      failure:
        step.status === "failed"
          ? (step.detail ?? resolve(msg("Failed, with no reason recorded")))
          : null,
      gaps:
        step.attempts > 1 ? [{ kind: "earlier_step_attempts" as const, count: step.attempts }] : [],
      checks: checksOf(step),
    };
    const times = {
      startedAtMs: isoMs(step.startedAt),
      endedAtMs: isoMs(step.endedAt),
      changedAtMs: isoMs(step.endedAt) ?? isoMs(step.startedAt),
    };
    const linkedId =
      step.environmentId === null || step.environmentId === environmentId
        ? null
        : EnvironmentId.make(step.environmentId);
    const agentKey =
      step.threadId === null
        ? null
        : linkedId === null
          ? threadWorkKey(step.threadId)
          : `remote:${linkedId}:${step.threadId}`;
    // A thread two steps used is one agent, under the step that used it first.
    const newAgent = agentKey !== null && !agents.has(agentKey);
    nodes.push({
      ...base,
      ...times,
      ...(newAgent ? {} : evidence),
      key: stepKey(step.name),
      parentKey: workflowKey,
      kind: "step",
      relation: "workflow_step",
      title: step.name,
      phase,
      currentTask: step.detail,
      questions: questions
        .filter((question) => question.name === step.name)
        .map((question) => ({
          key: question.askingId ?? question.name,
          kind: "workflow_question" as const,
          requestId: null,
          askedAtMs: isoMs(question.askedAt),
        })),
    });
    if (!newAgent) continue;
    agents.add(agentKey);
    nodes.push({
      ...base,
      ...times,
      ...evidence,
      key: agentKey,
      environmentId: linkedId ?? environmentId,
      parentKey: stepKey(step.name),
      kind: "agent",
      relation: "workflow_step",
      title: step.name,
      target: linkedId === null ? { environmentId, threadId: ThreadId.make(step.threadId!) } : null,
      workflowStep: {
        environmentId,
        workflowRunId: run.runId,
        step: step.name,
        attempt: step.attempts,
      },
      phase,
      reportedDone: step.status === "completed",
      currentTask: step.said,
    });
  }
  return {
    nodes,
    links: reviews.flatMap(({ name, card }) =>
      card.producerSteps.map((producer) => ({
        fromKey: stepKey(producer),
        toKey: stepKey(name),
        meaning: "required_by_review" as const,
      })),
    ),
  };
}
