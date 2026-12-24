import * as Schema from "effect/Schema";

import {
  EventId,
  NonNegativeInt,
  PositiveInt,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestrationV2RunAttempt, OrchestrationV2RunStatus } from "./orchestrationV2.ts";

export const RUN_DIAGNOSTICS_PAGE_SIZE = 20;
export const RUN_DIAGNOSTICS_MAX_RESPONSE_BYTES = 64 * 1024;
export const RUN_DIAGNOSTICS_TIMEOUT_MS = 2_000;

const MAX_ID_LENGTH = 1_024;
const SelectedThreadId = ThreadId.check(Schema.isMaxLength(MAX_ID_LENGTH));
const SelectedRunId = RunId.check(Schema.isMaxLength(MAX_ID_LENGTH));

/**
 * One exact selection in the connected environment. A workflow step attempt answers with the runs
 * it recorded; read each of those with its own `run` target, since the attempt numbers differ.
 */
export const RunDiagnosticsTarget = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("run"),
    threadId: SelectedThreadId,
    runId: SelectedRunId,
  }),
  Schema.Struct({
    type: Schema.Literal("attempt"),
    threadId: SelectedThreadId,
    runId: SelectedRunId,
    attemptId: RunAttemptId.check(Schema.isMaxLength(MAX_ID_LENGTH)),
  }),
  Schema.Struct({
    type: Schema.Literal("workflow_step"),
    workflowRunId: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_ID_LENGTH)),
    step: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_ID_LENGTH)),
    attempt: PositiveInt,
  }),
]);
export type RunDiagnosticsTarget = typeof RunDiagnosticsTarget.Type;

export const RunDiagnosticsInput = Schema.Struct({
  target: RunDiagnosticsTarget,
  /** A page's `nextCursor`, valid only with the same target. */
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8 * MAX_ID_LENGTH))),
});
export type RunDiagnosticsInput = typeof RunDiagnosticsInput.Type;

export const RunDiagnosticsTrace = Schema.Struct({
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
  durationMs: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The span exists only in this record: no trace file or exporter ever held it. */
  localOnly: Schema.Boolean,
});
export type RunDiagnosticsTrace = typeof RunDiagnosticsTrace.Type;

export const RunDiagnosticsChange = Schema.Literals([
  "run.created",
  "run.updated",
  "run-attempt.created",
  "run-attempt.updated",
  "provider-thread.updated",
]);
export type RunDiagnosticsChange = typeof RunDiagnosticsChange.Type;

export const RunDiagnosticsOperation = Schema.Literals([
  "write",
  "command",
  "guarded_run",
  "guarded_provider_thread",
]);
export type RunDiagnosticsOperation = typeof RunDiagnosticsOperation.Type;

export const RunDiagnosticsUncommittedOutcome = Schema.Literals([
  "skipped",
  "failed",
  "rolled_back",
  "indeterminate",
]);
export type RunDiagnosticsUncommittedOutcome = typeof RunDiagnosticsUncommittedOutcome.Type;

export const RunDiagnosticsRecord = Schema.Union([
  /** A change the event log still holds. Changes with the same span came from one operation. */
  Schema.Struct({
    type: Schema.Literal("committed"),
    eventId: EventId,
    sequence: NonNegativeInt,
    change: RunDiagnosticsChange,
    /** Null for a change to the run itself, which names no attempt. */
    attemptId: Schema.NullOr(RunAttemptId),
    /** The status this change recorded, which later changes may have replaced. */
    status: Schema.NullOr(
      Schema.Union([OrchestrationV2RunStatus, OrchestrationV2RunAttempt.fields.status]),
    ),
    recordedAt: Schema.DateTimeUtc,
    /** Null when the change is saved but its trace detail is not available. */
    trace: Schema.NullOr(RunDiagnosticsTrace),
  }),
  /** An operation on this selection that saved nothing. It says nothing about the agent's outcome. */
  Schema.Struct({
    type: Schema.Literal("uncommitted"),
    outcome: RunDiagnosticsUncommittedOutcome,
    operation: RunDiagnosticsOperation,
    attemptId: Schema.NullOr(RunAttemptId),
    recordedAt: Schema.DateTimeUtc,
    trace: RunDiagnosticsTrace,
  }),
]);
export type RunDiagnosticsRecord = typeof RunDiagnosticsRecord.Type;

export const RunDiagnosticsAttempt = Schema.Struct({
  id: RunAttemptId,
  ordinal: PositiveInt,
  reason: OrchestrationV2RunAttempt.fields.reason,
  status: OrchestrationV2RunAttempt.fields.status,
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type RunDiagnosticsAttempt = typeof RunDiagnosticsAttempt.Type;

export const RunDiagnosticsCoverage = Schema.Struct({
  /** `more` until the last page; then `partial` when older changes are no longer retained. */
  history: Schema.Literals(["complete", "partial", "more"]),
  /** Trace details and unsaved writes. `partial` says some may be missing, never that none exist. */
  traces: Schema.Literals(["complete", "partial", "unavailable"]),
  /** Recording has no known gap after this time. Null while trace details are unavailable. */
  tracesSince: Schema.NullOr(Schema.DateTimeUtc),
  /** Evidence was left out because the current database could not confirm where it came from. */
  unverifiedWithheld: Schema.Boolean,
});
export type RunDiagnosticsCoverage = typeof RunDiagnosticsCoverage.Type;

export const RunDiagnosticsPage = Schema.Struct({
  type: Schema.Literal("run"),
  threadId: ThreadId,
  runId: RunId,
  /** Set when one attempt was selected; `records` then holds only that attempt's own. */
  attemptId: Schema.NullOr(RunAttemptId),
  checkedAt: Schema.DateTimeUtc,
  /** Current state, which retained records alone cannot establish. */
  run: Schema.Struct({
    status: OrchestrationV2RunStatus,
    activeAttemptId: Schema.NullOr(RunAttemptId),
    requestedAt: Schema.DateTimeUtc,
    startedAt: Schema.NullOr(Schema.DateTimeUtc),
    completedAt: Schema.NullOr(Schema.DateTimeUtc),
  }),
  /** Newest first. */
  attempts: Schema.Array(RunDiagnosticsAttempt),
  attemptsTruncated: Schema.Boolean,
  /** Newest first. A page can be short, or empty, and still have a `nextCursor`. */
  records: Schema.Array(RunDiagnosticsRecord),
  /** Reaches earlier records; null on the last page. */
  nextCursor: Schema.NullOr(Schema.String),
  coverage: RunDiagnosticsCoverage,
});
export type RunDiagnosticsPage = typeof RunDiagnosticsPage.Type;

export const RunDiagnosticsWorkflowStep = Schema.Struct({
  type: Schema.Literal("workflow_step"),
  workflowRunId: TrimmedNonEmptyString,
  step: TrimmedNonEmptyString,
  attempt: PositiveInt,
  checkedAt: Schema.DateTimeUtc,
  /** The runs this step attempt recorded and this environment verified. A correction adds one. */
  runs: Schema.Array(
    Schema.Struct({ threadId: ThreadId, runId: RunId, status: OrchestrationV2RunStatus }),
  ),
  gaps: Schema.Array(
    Schema.Literals([
      /** It ran in a linked environment. Open its thread there. */
      "linked_environment",
      /** It has no recorded run, or one this environment can no longer verify. */
      "missing_link",
      /** It is not an agent step, so it never has a run of its own. */
      "no_agent_run",
      "truncated",
    ]),
  ),
});
export type RunDiagnosticsWorkflowStep = typeof RunDiagnosticsWorkflowStep.Type;

export const RunDiagnosticsResult = Schema.Union([RunDiagnosticsPage, RunDiagnosticsWorkflowStep]);
export type RunDiagnosticsResult = typeof RunDiagnosticsResult.Type;

const RUN_DIAGNOSTICS_FAILURE_MESSAGES = {
  // One reason for every selection that cannot be read, so a refusal reveals nothing about it.
  unavailable: "Diagnostics are not available for this selection.",
  timeout: "Reading diagnostics took too long.",
} as const;

export class RunDiagnosticsError extends Schema.TaggedError<RunDiagnosticsError>()(
  "RunDiagnosticsError",
  {
    reason: Schema.Literals(
      Object.keys(RUN_DIAGNOSTICS_FAILURE_MESSAGES) as Array<
        keyof typeof RUN_DIAGNOSTICS_FAILURE_MESSAGES
      >,
    ),
  },
) {
  override get message(): string {
    return RUN_DIAGNOSTICS_FAILURE_MESSAGES[this.reason];
  }
}
