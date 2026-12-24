import type { WorkAttempt, WorkNode, WorkRun } from "@t3tools/client-runtime/work/graph";
import { WORK_ATTEMPT_LABELS } from "@t3tools/client-runtime/work/labels";
import {
  createRunDiagnosticsLookup,
  type RunDiagnosticsAvailability,
  type RunDiagnosticsLookupClient,
  type RunDiagnosticsTarget,
} from "@t3tools/client-runtime/work/run-diagnostics";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import {
  RunDiagnosticsPageView,
  RunDiagnosticsStatus,
  RunDiagnosticsStepRuns,
} from "./RunDiagnosticsResult";

interface Choice {
  readonly value: string;
  readonly label: string;
  readonly target: RunDiagnosticsTarget;
  /** Recorded as not started, which is not the same as having no evidence. */
  readonly notStarted: boolean;
}

type AttemptChoice = Pick<WorkAttempt, "id" | "ordinal" | "status"> & { readonly started: boolean };

/**
 * What the server wrote for one exact run or attempt, looked up only when asked. Mount it with a
 * key of its selection, connection and permission: any of them changing drops the result and
 * cancels a lookup still on its way.
 */
export function RunDiagnosticsSection(props: {
  readonly node: WorkNode;
  readonly run: WorkRun | undefined;
  readonly connected: boolean;
  readonly availability: RunDiagnosticsAvailability;
  readonly lookupClient: RunDiagnosticsLookupClient;
}) {
  const { node, run, connected, availability } = props;
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const [lookup] = useState(() => createRunDiagnosticsLookup(props.lookupClient));
  const latest = useSyncExternalStore(lookup.subscribe, lookup.getSnapshot, lookup.getSnapshot);
  const [picked, setPicked] = useState<string | null>(null);
  // A step attempt only names runs; the one the viewer opened from it is what is shown next.
  const [stepRun, setStepRun] = useState<RunDiagnosticsTarget | null>(null);
  // An unopened agent's attempts are known only once a whole-run page lists them.
  const [listed, setListed] = useState<ReadonlyArray<AttemptChoice>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a diagnostics request still running when the inspector leaves this selection
  useEffect(() => () => lookup.clear(), [lookup]);
  if (availability === "hidden") return null;

  const { target, workflowStep } = node;
  const attempts: ReadonlyArray<AttemptChoice> =
    run?.attempts?.map((attempt) => ({ ...attempt, started: attempt.startedAtMs !== null })) ??
    listed;
  const choices: ReadonlyArray<Choice> =
    run !== undefined && target !== null
      ? [
          ...attempts.map((attempt) => ({
            value: attempt.id as string,
            label: gt`Attempt ${{ number: attempt.ordinal }} · ${{ state: m(WORK_ATTEMPT_LABELS[attempt.status]) }}`,
            target: {
              type: "attempt" as const,
              threadId: target.threadId,
              runId: run.runId,
              attemptId: attempt.id,
            },
            notStarted: attempt.status === "pending" && !attempt.started,
          })),
          {
            value: "run",
            label: gt`Whole run`,
            target: { type: "run", threadId: target.threadId, runId: run.runId },
            notStarted: false,
          },
        ]
      : workflowStep !== null && target !== null
        ? [
            {
              value: "step",
              label: gt`Step attempt ${{ number: workflowStep.attempt }}`,
              target: {
                type: "workflow_step",
                workflowRunId: workflowStep.workflowRunId,
                step: workflowStep.step,
                attempt: workflowStep.attempt,
              },
              notStarted: false,
            },
          ]
        : [];
  const choice =
    choices.find((candidate) => candidate.value === picked) ??
    choices.find((candidate) => candidate.value === run?.attempts?.at(-1)?.id) ??
    choices.at(-1);
  const environmentId = run?.environmentId ?? target?.environmentId;
  const asked = stepRun ?? choice?.target;
  // A retry can make a newer attempt the selected one while an older result is still here.
  const view = asked !== undefined && lookup.isAbout(asked) ? latest : ({ kind: "idle" } as const);
  const page =
    view.kind === "loading"
      ? view.shown
      : view.kind === "result" && view.result.type === "run"
        ? view.result
        : null;
  const loading = view.kind === "loading";
  const check = async (next: RunDiagnosticsTarget) => {
    if (environmentId === undefined) return;
    await lookup.check(environmentId, next);
    const shown = lookup.getSnapshot();
    if (shown.kind !== "result" || shown.result.type !== "run" || !lookup.isAbout(next)) return;
    if (next.type !== "run" || run === undefined) return;
    setListed(
      [...shown.result.attempts]
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((attempt) => ({ ...attempt, started: attempt.startedAt !== null })),
    );
    // The new attempts join the choices beside the run whose page listed them.
    setPicked("run");
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1.5">
      <h4 id={headingId} className="font-medium">
        <T>Run diagnostics</T>
      </h4>
      {choice === undefined || asked === undefined ? (
        <p className="text-muted-foreground">
          {node.kind === "agent" ? (
            <T>This agent has no run of its own on the server, so there is nothing to look up.</T>
          ) : (
            <T>Only agent runs have server diagnostics.</T>
          )}
        </p>
      ) : (
        <>
          {choices.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Run or attempt to check`}
              className="flex flex-wrap gap-1"
            >
              {choices.map((candidate) => (
                <Button
                  key={candidate.value}
                  size="micro"
                  variant={candidate === choice ? "secondary" : "ghost-muted"}
                  aria-pressed={candidate === choice}
                  onClick={() => {
                    lookup.clear();
                    setPicked(candidate.value);
                  }}
                >
                  {candidate.label}
                </Button>
              ))}
            </div>
          ) : null}
          {choice.notStarted ? (
            <p className="text-muted-foreground">
              <T>This attempt has not started.</T>
            </p>
          ) : availability === "upgrade_required" ? (
            <p className="text-muted-foreground">
              <RunDiagnosticsStatus kind="upgrade_required" />
            </p>
          ) : !connected ? (
            <p className="text-warning-foreground">
              <RunDiagnosticsStatus kind="disconnected" />
            </p>
          ) : (
            <div className="flex flex-col gap-1.5" aria-busy={loading}>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void check(asked)}
                >
                  {loading ? <Spinner size="xs" /> : null}
                  {view.kind === "idle" ? <T>Run diagnostics</T> : <T>Check again</T>}
                </Button>
                {stepRun === null ? null : (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      lookup.clear();
                      setStepRun(null);
                    }}
                  >
                    <T>Back to the step</T>
                  </Button>
                )}
              </div>
              <div role="status" className="flex flex-col gap-1.5">
                <p className="empty:hidden">
                  <RunDiagnosticsStatus kind={view.kind} />
                </p>
                {page === null ? null : <RunDiagnosticsPageView page={page} />}
                {view.kind === "result" && view.result.type === "workflow_step" ? (
                  <RunDiagnosticsStepRuns
                    result={view.result}
                    onCheck={(next) => {
                      setStepRun(next);
                      void check(next);
                    }}
                  />
                ) : null}
              </div>
              {page !== null && page.nextCursor !== null ? (
                <div>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={loading}
                    onClick={() => void lookup.loadEarlier()}
                  >
                    <T>Load earlier writes</T>
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
}
