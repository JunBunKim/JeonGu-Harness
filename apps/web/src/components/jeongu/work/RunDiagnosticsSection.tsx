import type { WorkNode } from "@t3tools/client-runtime/work/graph";
import { WORK_ATTEMPT_LABELS } from "@t3tools/client-runtime/work/labels";
import {
  createRunDiagnosticsLookup,
  runDiagnosticsChoices,
  type ListedRunAttempt,
  type RunDiagnosticsChoice,
  type RunDiagnosticsTarget,
} from "@t3tools/client-runtime/work/run-diagnostics";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import {
  runDiagnosticsClient,
  useRunDiagnosticsAccess,
  type RunDiagnosticsAccess,
} from "~/state/runDiagnostics";
import {
  RunDiagnosticsPageView,
  RunDiagnosticsStatus,
  RunDiagnosticsStepRuns,
} from "./RunDiagnosticsResult";

/**
 * What the server wrote for one exact run, attempt or step, looked up only when asked. Each server
 * answers for itself: the one the agent runs on, and the one that hosts its workflow. The selection
 * and either server's connection or permission changing drops the result and cancels a lookup still
 * on its way.
 */
export function RunDiagnosticsSection({ node }: { node: WorkNode }) {
  const own = useRunDiagnosticsAccess(node.environmentId);
  const workflow = useRunDiagnosticsAccess(node.workflowStep?.environmentId ?? null);
  return (
    <RunDiagnosticsLookup
      key={JSON.stringify([node.key, node.currentRunId, own, workflow])}
      node={node}
      own={own}
      workflow={workflow}
    />
  );
}

function RunDiagnosticsLookup(props: {
  readonly node: WorkNode;
  readonly own: RunDiagnosticsAccess;
  readonly workflow: RunDiagnosticsAccess;
}) {
  const { node, own, workflow } = props;
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const [lookup] = useState(() => createRunDiagnosticsLookup(runDiagnosticsClient));
  const latest = useSyncExternalStore(lookup.subscribe, lookup.getSnapshot, lookup.getSnapshot);
  const [picked, setPicked] = useState<string | null>(null);
  // A step attempt only names runs; the one the viewer opened from it is what is shown next.
  const [stepRun, setStepRun] = useState<RunDiagnosticsTarget | null>(null);
  // An unopened agent's attempts are known only once a whole-run page lists them.
  const [listed, setListed] = useState<ReadonlyArray<ListedRunAttempt>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a diagnostics request still running when the inspector leaves this selection
  useEffect(() => () => lookup.clear(), [lookup]);

  const accessTo = (choice: RunDiagnosticsChoice) =>
    choice.environmentId === node.environmentId ? own : workflow;
  const named = runDiagnosticsChoices(node, listed);
  const choices = named.filter((choice) => accessTo(choice).availability !== "hidden");
  const choice =
    choices.find((candidate) => candidate.key === picked) ??
    choices.find((candidate) => candidate.preferred) ??
    choices[0];
  const title = (
    <h4 id={headingId} className="font-medium">
      <T>Run diagnostics</T>
    </h4>
  );
  if (choice === undefined) {
    return named.length > 0 || own.availability === "hidden" ? null : (
      <section aria-labelledby={headingId} className="flex flex-col gap-1.5">
        {title}
        <p className="text-muted-foreground">
          {node.kind === "agent" ? (
            <T>No run of its own is recorded for this agent, so there is nothing to look up.</T>
          ) : (
            <T>Only agent runs have server diagnostics.</T>
          )}
        </p>
      </section>
    );
  }

  const { availability, connected } = accessTo(choice);
  const asked = stepRun ?? choice.target;
  // A retry can make a newer attempt the selected one while an older result is still here.
  const view = lookup.isAbout(asked) ? latest : ({ kind: "idle" } as const);
  const page =
    view.kind === "loading"
      ? view.shown
      : view.kind === "result" && view.result.type === "run"
        ? view.result
        : null;
  const loading = view.kind === "loading";
  const labelOf = (candidate: RunDiagnosticsChoice) => {
    switch (candidate.kind) {
      case "attempt":
        return gt`Attempt ${{ number: candidate.ordinal }} · ${{ state: m(WORK_ATTEMPT_LABELS[candidate.status]) }}`;
      case "run":
        return gt`Whole run`;
      case "step":
        return gt`Step attempt ${{ number: candidate.attempt }}`;
    }
  };
  const check = async (target: RunDiagnosticsTarget) => {
    await lookup.check(choice.environmentId, target);
    const shown = lookup.getSnapshot();
    // A run opened from a step can be another one, so its attempts are not this agent's.
    if (choice.kind !== "run" || !lookup.isAbout(target)) return;
    if (shown.kind !== "result" || shown.result.type !== "run") return;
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
      {title}
      {choices.length > 1 ? (
        <div role="group" aria-label={gt`Run or attempt to check`} className="flex flex-wrap gap-1">
          {choices.map((candidate) => (
            <Button
              key={candidate.key}
              size="micro"
              variant={candidate === choice ? "secondary" : "ghost-muted"}
              aria-pressed={candidate === choice}
              onClick={() => {
                lookup.clear();
                setStepRun(null);
                setPicked(candidate.key);
              }}
            >
              {labelOf(candidate)}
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
    </section>
  );
}
