import {
  RUN_DIAGNOSTICS_GAP_LABELS,
  RUN_DIAGNOSTICS_OUTCOME_LABELS,
  RUN_DIAGNOSTICS_STATUS_LABELS,
} from "@t3tools/client-runtime/work/labels";
import type {
  RunDiagnosticsPage,
  RunDiagnosticsRecord,
  RunDiagnosticsTarget,
  RunDiagnosticsView,
  RunDiagnosticsWorkflowStep,
} from "@t3tools/client-runtime/work/run-diagnostics";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { ChevronDownIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useWorkTime } from "./workPresentation";

const useDiagnosticsTime = () => {
  const formatTime = useWorkTime();
  return (at: DateTime.Utc) => formatTime(DateTime.toEpochMillis(at));
};

function TraceDetails({ trace }: { trace: NonNullable<RunDiagnosticsRecord["trace"]> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <Button
        size="micro"
        variant="ghost-muted"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <T>Trace details</T>
        <ChevronDownIcon className={cn(!open && "-rotate-90")} />
      </Button>
      {open ? (
        <span id={id} className="flex basis-full flex-col">
          <span className="font-mono break-all">trace {trace.traceId}</span>
          <span className="font-mono break-all">span {trace.spanId}</span>
          {trace.localOnly ? (
            <span>
              <T>Kept only in this record. No trace file or exporter has it.</T>
            </span>
          ) : null}
        </span>
      ) : null}
    </>
  );
}

function DiagnosticsRecord({ record }: { record: RunDiagnosticsRecord }) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useDiagnosticsTime();
  const committed = record.type === "committed";
  return (
    <li className="flex flex-col gap-0.5 border-t border-border/50 py-1.5 first:border-t-0">
      <span className="wrap-break-word">
        {committed && record.status !== null
          ? gt`Server recorded ${{ state: m(RUN_DIAGNOSTICS_STATUS_LABELS[record.status]) }} · `
          : null}
        <span className={committed ? undefined : "text-warning-foreground"}>
          {committed ? gt`Write committed` : m(RUN_DIAGNOSTICS_OUTCOME_LABELS[record.outcome])}
        </span>
        {record.trace === null ? null : ` · ${formatDuration(record.trace.durationMs, m)}`}
      </span>
      <span className="flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
        <span>{formatTime(record.recordedAt)}</span>
        <span className="font-mono">{committed ? record.change : record.operation}</span>
        {record.trace === null ? (
          <span className="text-warning-foreground">
            <T>Trace unavailable</T>
          </span>
        ) : (
          <TraceDetails trace={record.trace} />
        )}
      </span>
    </li>
  );
}

function Coverage({ coverage }: { coverage: RunDiagnosticsPage["coverage"] }) {
  const formatTime = useDiagnosticsTime();
  return (
    <div className="flex flex-col gap-0.5 text-2xs text-muted-foreground empty:hidden">
      {coverage.traces === "unavailable" ? (
        <span className="font-medium text-warning-foreground">
          <T>Trace unavailable</T>
        </span>
      ) : null}
      {coverage.history === "partial" || coverage.traces === "partial" ? (
        <span className="font-medium text-warning-foreground">
          <T>Partial</T>
        </span>
      ) : null}
      {coverage.history === "partial" ? (
        <span>
          <T>Older changes of this run are no longer kept.</T>
        </span>
      ) : null}
      {coverage.traces === "partial" ? (
        <span>
          <T>Some trace details and unsaved writes may be missing.</T>
        </span>
      ) : null}
      {coverage.tracesSince === null ? null : (
        <span>
          <T>
            No known gap in trace details since <Var>{formatTime(coverage.tracesSince)}</Var>.
          </T>
        </span>
      )}
      {coverage.unverifiedWithheld ? (
        <span>
          <T>Some evidence is withheld because its origin could not be confirmed.</T>
        </span>
      ) : null}
    </div>
  );
}

export function RunDiagnosticsPageView({ page }: { page: RunDiagnosticsPage }) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useDiagnosticsTime();
  return (
    <>
      <p className="text-2xs text-muted-foreground">
        {gt`Checked ${{ time: formatTime(page.checkedAt) }} · Run is ${{ state: m(RUN_DIAGNOSTICS_STATUS_LABELS[page.run.status]) }}`}
      </p>
      <Coverage coverage={page.coverage} />
      {page.records.length > 0 ? (
        <ol aria-label={gt`Server writes, newest first`} className="flex flex-col">
          {page.records.map((record) => (
            <DiagnosticsRecord
              key={
                record.type === "committed"
                  ? record.eventId
                  : `${record.trace.traceId}:${record.trace.spanId}:${record.attemptId ?? ""}`
              }
              record={record}
            />
          ))}
        </ol>
      ) : page.nextCursor === null ? (
        <p>
          <T>No write is recorded for this selection.</T>
        </p>
      ) : null}
      <p className="text-2xs text-pretty text-muted-foreground">
        <T>
          This shows what the server saved. A committed write can be the one that records a failure,
          and none of it says why the agent failed.
        </T>
      </p>
    </>
  );
}

/** A step attempt has no record of its own: it names the runs that do. */
export function RunDiagnosticsStepRuns(props: {
  readonly result: RunDiagnosticsWorkflowStep;
  readonly onCheck: (target: RunDiagnosticsTarget) => void;
}) {
  const { result } = props;
  const gt = useGT();
  const m = useMessages();
  const formatTime = useDiagnosticsTime();
  return (
    <>
      <p className="text-2xs text-muted-foreground">
        {gt`Checked ${{ time: formatTime(result.checkedAt) }} · Runs recorded by this step attempt`}
      </p>
      {result.runs.length > 0 ? (
        <ul className="flex flex-wrap gap-1">
          {result.runs.map(({ threadId, runId, status }, index) => (
            <li key={runId}>
              <Button
                size="xs"
                variant="outline"
                onClick={() => props.onCheck({ type: "run", threadId, runId })}
              >
                {gt`Check run ${{ number: index + 1 }} · ${{ state: m(RUN_DIAGNOSTICS_STATUS_LABELS[status]) }}`}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {result.gaps.map((gap) => (
        <p key={gap} className="text-warning-foreground">
          {m(RUN_DIAGNOSTICS_GAP_LABELS[gap])}
        </p>
      ))}
    </>
  );
}

export function RunDiagnosticsStatus({ kind }: { kind: RunDiagnosticsView["kind"] }) {
  switch (kind) {
    case "upgrade_required":
      return <T>Server upgrade required</T>;
    case "disconnected":
      return <T>Updates uncertain</T>;
    case "timed_out":
      return <T>The server took too long to read this. Check again when it is less busy.</T>;
    case "unavailable":
      return <T>Trace unavailable</T>;
    case "idle":
    case "loading":
    case "result":
      return null;
  }
}
