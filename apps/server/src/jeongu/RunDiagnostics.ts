import { EventId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2RunAttempt,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  RUN_DIAGNOSTICS_MAX_RESPONSE_BYTES,
  RUN_DIAGNOSTICS_PAGE_SIZE,
  RUN_DIAGNOSTICS_TIMEOUT_MS,
  RunDiagnosticsAttempt,
  RunDiagnosticsChange,
  RunDiagnosticsError,
  RunDiagnosticsPage,
  type RunDiagnosticsInput,
  type RunDiagnosticsRecord,
  type RunDiagnosticsResult,
  type RunDiagnosticsTarget,
  type RunDiagnosticsWorkflowStep,
} from "@t3tools/contracts/runDiagnostics";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as RunDiagnosticsStore from "./RunDiagnosticsStore.ts";

// A window of a busy thread reads in about 15 ms; a page stops at 65,536 events or half its time.
const WINDOW_EVENTS = 4_096;
const MAX_WINDOWS = 16;
const SCAN_BUDGET_NANOS = 1_000_000_000n;
const ROW_LIMIT = 64;

type RunSelection = Exclude<RunDiagnosticsTarget, { readonly type: "workflow_step" }>;
/** The selection's first change: nothing older belongs to it. */
const creationOf = (target: RunSelection): RunDiagnosticsChange =>
  target.type === "attempt" ? "run-attempt.created" : "run.created";

/** Orders both kinds of record: an unsaved write follows the event that was newest when it ran. */
interface Position {
  readonly sequence: number;
  /** Zero for an event; the store's row for an unsaved write. */
  readonly id: number;
}
const START: Position = { sequence: 0, id: 0 };
const END: Position = { sequence: Number.MAX_SAFE_INTEGER, id: 0 };
const compare = (left: Position, right: Position) =>
  left.sequence - right.sequence || left.id - right.id;
interface Placed {
  readonly position: Position;
  readonly record: RunDiagnosticsRecord;
}

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    attemptId: Schema.NullOr(RunAttemptId),
    sequence: Schema.Int,
    id: Schema.Int,
    /** An earlier page held the creation, so no older change is left to look for. */
    created: Schema.Boolean,
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);

const decodeRun = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: OrchestrationV2RunStatus,
    activeAttemptId: Schema.NullOr(RunAttemptId),
    requestedAt: Schema.DateTimeUtcFromString,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
const decodeAttempts = Schema.decodeUnknownEffect(
  Schema.Array(
    RunDiagnosticsAttempt.mapFields((fields) => ({
      ...fields,
      startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
      completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    })),
  ),
);
const decodeEvents = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      sequence: Schema.Int,
      eventId: EventId,
      change: RunDiagnosticsChange,
      attemptId: Schema.NullOr(RunAttemptId),
      status: Schema.NullOr(
        Schema.Union([OrchestrationV2RunStatus, OrchestrationV2RunAttempt.fields.status]),
      ),
      recordedAt: Schema.DateTimeUtcFromString,
    }),
  ),
);
const encodePage = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RunDiagnosticsPage)),
);

const decodeWorkflowRuns = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ threadId: ThreadId, runId: RunId, status: OrchestrationV2RunStatus }),
  ),
);

const wireTrace = ({ durationUs, ...trace }: RunDiagnosticsStore.RunTrace) => ({
  ...trace,
  durationMs: durationUs / 1_000,
});

const unavailable = new RunDiagnosticsError({ reason: "unavailable" });

export class RunDiagnostics extends Context.Service<
  RunDiagnostics,
  {
    /** `sessionLive` is asked before anything is read and again right before the answer leaves. */
    readonly read: (
      input: RunDiagnosticsInput,
      sessionLive: Effect.Effect<boolean>,
    ) => Effect.Effect<RunDiagnosticsResult, RunDiagnosticsError>;
  }
>()("t3/jeongu/RunDiagnostics") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* RunDiagnosticsStore.RunDiagnosticsStore;

  /** The run's current state, or a refusal unless it, its thread and its attempt all still match. */
  const readSelection = Effect.fnUntraced(function* (target: RunSelection) {
    const [run] = yield* sql`
      SELECT
        r.status,
        json_extract(r.payload_json, '$.activeAttemptId') AS "activeAttemptId",
        json_extract(r.payload_json, '$.requestedAt') AS "requestedAt",
        json_extract(r.payload_json, '$.startedAt') AS "startedAt",
        json_extract(r.payload_json, '$.completedAt') AS "completedAt"
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.run_id = ${target.runId} AND r.thread_id = ${target.threadId}
        AND t.deleted_at IS NULL
        ${
          target.type === "run"
            ? sql``
            : sql`AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts a
                WHERE a.attempt_id = ${target.attemptId}
                  AND a.run_id = r.run_id AND a.thread_id = r.thread_id
              )`
        }
    `.pipe(NodeSqliteClient.readOnly);
    if (run === undefined) return yield* unavailable;
    const attempts = yield* sql`
      SELECT
        attempt_id AS id,
        attempt_ordinal AS ordinal,
        json_extract(payload_json, '$.reason') AS reason,
        json_extract(payload_json, '$.status') AS status,
        json_extract(payload_json, '$.startedAt') AS "startedAt",
        json_extract(payload_json, '$.completedAt') AS "completedAt"
      FROM orchestration_v2_projection_run_attempts
      WHERE run_id = ${target.runId} AND thread_id = ${target.threadId}
      ORDER BY attempt_ordinal DESC
      LIMIT ${RUN_DIAGNOSTICS_PAGE_SIZE + 1}
    `.pipe(NodeSqliteClient.readOnly);
    return {
      run: yield* decodeRun(run),
      attempts: yield* decodeAttempts(attempts.slice(0, RUN_DIAGNOSTICS_PAGE_SIZE)),
      attemptsTruncated: attempts.length > RUN_DIAGNOSTICS_PAGE_SIZE,
    };
  });

  const inThread = (target: RunSelection, before: number) => sql`
    application_event_version = 2 AND aggregate_kind = 'thread'
      AND stream_id = ${target.threadId} AND sequence < ${before}
  `;
  // The CASE reads the event type first, so streamed updates never have their payload parsed.
  const matches = (target: RunSelection) =>
    target.type === "attempt"
      ? sql`CASE event_type
          WHEN 'run-attempt.created' THEN json_extract(payload_json, '$.id')
          WHEN 'run-attempt.updated' THEN json_extract(payload_json, '$.id')
        END = ${target.attemptId}`
      : sql`CASE event_type
          WHEN 'run.created' THEN json_extract(payload_json, '$.id')
          WHEN 'run.updated' THEN json_extract(payload_json, '$.id')
          WHEN 'run-attempt.created' THEN json_extract(payload_json, '$.runId')
          WHEN 'run-attempt.updated' THEN json_extract(payload_json, '$.runId')
          WHEN 'provider-thread.updated' THEN json_extract(metadata_json, '$.runId')
        END = ${target.runId}`;

  /** The selection's changes below `before`, newest first, complete down to `floor`. */
  const readCommitted = Effect.fnUntraced(function* (target: RunSelection, before: Position) {
    const startedAt = yield* Clock.monotonicTimeNanos;
    const found: Array<Placed> = [];
    let upper = before.id > 0 ? before.sequence + 1 : before.sequence;
    for (let window = 0; window < MAX_WINDOWS; window++) {
      const [edge] = yield* sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_events
          INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE ${inThread(target, upper)}
        ORDER BY sequence DESC LIMIT 1 OFFSET ${WINDOW_EVENTS - 1}
      `.pipe(NodeSqliteClient.readOnly);
      const rows = yield* sql`
        SELECT
          sequence,
          event_id AS "eventId",
          event_type AS change,
          occurred_at AS "recordedAt",
          CASE WHEN event_type IN ('run-attempt.created', 'run-attempt.updated')
            THEN json_extract(payload_json, '$.id') END AS "attemptId",
          CASE WHEN event_type != 'provider-thread.updated'
            THEN json_extract(payload_json, '$.status') END AS status
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE ${inThread(target, upper)} AND sequence >= ${edge?.sequence ?? 0}
          AND ${matches(target)}
        ORDER BY sequence DESC
        LIMIT ${ROW_LIMIT}
      `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeEvents));
      const links = yield* store.links(rows.map((row) => row.eventId));
      for (const row of rows) {
        const trace = links.get(row.eventId);
        // Only the link tells a guarded update of the run's own thread from a provider's others.
        if (row.change === "provider-thread.updated" && trace === undefined) continue;
        found.push({
          position: { sequence: row.sequence, id: 0 },
          record: {
            type: "committed",
            ...row,
            trace: trace === undefined ? null : wireTrace(trace),
          },
        });
      }
      if (rows.some((row) => row.change === creationOf(target))) {
        return { found, floor: START, created: true };
      }
      const last = rows.at(-1);
      if (rows.length === ROW_LIMIT && last !== undefined) upper = last.sequence;
      else if (edge === undefined) return { found, floor: START, created: false };
      else upper = edge.sequence;
      if (
        found.length > RUN_DIAGNOSTICS_PAGE_SIZE ||
        (yield* Clock.monotonicTimeNanos) - startedAt > SCAN_BUDGET_NANOS
      )
        break;
    }
    return { found, floor: { sequence: upper, id: 0 }, created: false };
  });

  /** Unsaved writes below `before` whose place in the thread's current history is confirmed. */
  const readUncommitted = Effect.fnUntraced(function* (target: RunSelection, before: Position) {
    const rows = yield* store.uncommitted({
      threadId: target.threadId,
      runId: target.runId,
      attemptId: target.type === "attempt" ? target.attemptId : null,
      before,
      limit: ROW_LIMIT,
    });
    const anchors =
      rows.length === 0
        ? []
        : yield* sql<{ readonly sequence: number; readonly event_id: string }>`
            SELECT sequence, event_id FROM orchestration_events
            WHERE ${inThread(target, END.sequence)}
              AND ${sql.in("sequence", [...new Set(rows.map((row) => row.anchor.sequence))])}
          `.pipe(NodeSqliteClient.readOnly);
    const stored = new Map(anchors.map((row) => [row.sequence, row.event_id]));
    const verified = rows.filter((row) => stored.get(row.anchor.sequence) === row.anchor.eventId);
    const last = rows.at(-1);
    return {
      found: verified.map((row): Placed => ({
        position: { sequence: row.anchor.sequence, id: row.id },
        record: {
          type: "uncommitted",
          outcome: row.outcome,
          operation: row.operation,
          attemptId: row.attemptId,
          recordedAt: DateTime.makeUnsafe(row.recordedAt),
          trace: wireTrace(row.trace),
        },
      })),
      floor:
        rows.length === ROW_LIMIT && last !== undefined
          ? { sequence: last.anchor.sequence, id: last.id }
          : START,
      withheld: verified.length < rows.length,
    };
  });

  const readRun = Effect.fnUntraced(function* (
    target: RunSelection,
    cursor: string | undefined,
    sessionLive: Effect.Effect<boolean>,
  ) {
    const attemptId = target.type === "attempt" ? target.attemptId : null;
    const scope = { threadId: target.threadId, runId: target.runId, attemptId };
    yield* readSelection(target);
    const from = cursor === undefined ? undefined : yield* decodeCursor(cursor);
    if (
      from !== undefined &&
      (from.threadId !== scope.threadId ||
        from.runId !== scope.runId ||
        from.attemptId !== scope.attemptId)
    )
      return yield* unavailable;
    const before = from ?? END;

    const committed = from?.created
      ? { found: [], floor: START, created: true }
      : yield* readCommitted(target, before);
    const uncommitted = yield* readUncommitted(target, before);
    // Below the higher floor one of the two lists is unread, so nothing there can be ordered yet.
    const floor =
      compare(committed.floor, uncommitted.floor) > 0 ? committed.floor : uncommitted.floor;
    const known = [...committed.found, ...uncommitted.found]
      .filter(({ position }) => compare(position, floor) >= 0)
      .sort((left, right) => compare(right.position, left.position));
    const since = yield* store.recordedSince;

    // Both checks again, so a grant, thread or run that went away meanwhile gets no answer.
    if (!(yield* sessionLive)) return yield* unavailable;
    const { run, attempts, attemptsTruncated } = yield* readSelection(target);
    const pageOf = Effect.fnUntraced(function* (count: number, attemptCount: number) {
      const shown = known.slice(0, count);
      const next =
        shown.length < known.length
          ? (shown.at(-1)?.position ?? before)
          : compare(floor, START) > 0
            ? floor
            : undefined;
      const missing = shown.some(({ record }) => record.trace === null);
      const page: RunDiagnosticsPage = {
        type: "run",
        ...scope,
        checkedAt: yield* DateTime.now,
        run,
        attempts: attempts.slice(0, attemptCount),
        attemptsTruncated: attemptsTruncated || attemptCount < attempts.length,
        records: shown.map(({ record }) => record),
        nextCursor:
          next === undefined
            ? null
            : yield* encodeCursor({
                ...scope,
                ...next,
                created:
                  from?.created === true ||
                  shown.some(
                    ({ record }) =>
                      record.type === "committed" && record.change === creationOf(target),
                  ),
              }),
        coverage: {
          history: next !== undefined ? "more" : committed.created ? "complete" : "partial",
          traces:
            since === undefined
              ? "unavailable"
              : missing || uncommitted.withheld || DateTime.toEpochMillis(run.requestedAt) < since
                ? "partial"
                : "complete",
          tracesSince: since === undefined ? null : DateTime.makeUnsafe(since),
          unverifiedWithheld: uncommitted.withheld,
        },
      };
      return { page, bytes: Buffer.byteLength(yield* encodePage(page)) };
    });
    let records = RUN_DIAGNOSTICS_PAGE_SIZE;
    let shownAttempts = attempts.length;
    while (true) {
      const { page, bytes } = yield* pageOf(records, shownAttempts);
      if (bytes <= RUN_DIAGNOSTICS_MAX_RESPONSE_BYTES) return page;
      if (records > 1) records = Math.ceil(records / 2);
      else if (shownAttempts > 0) shownAttempts = Math.floor(shownAttempts / 2);
      else return yield* unavailable;
    }
  });

  const readWorkflowStep = Effect.fnUntraced(function* (
    target: Extract<RunDiagnosticsTarget, { readonly type: "workflow_step" }>,
  ) {
    const [step] = yield* sql<{ readonly kind: string; readonly attempts: number }>`
      SELECT s.kind, s.attempts FROM workflow_steps s
      JOIN workflow_runs r ON r.run_id = s.run_id
      WHERE s.run_id = ${target.workflowRunId} AND s.name = ${target.step}
    `.pipe(NodeSqliteClient.readOnly);
    // Each turn the attempt recorded. A linked environment's IDs stay on this server.
    const links = yield* sql<{
      readonly elsewhere: number;
      readonly thread_id: string | null;
      readonly run_id: string | null;
      readonly status: string | null;
    }>`
      SELECT
        link.environment_id IS NOT NULL AS elsewhere, r.thread_id, r.run_id, r.status
      FROM (
        SELECT thread_id, environment_id, turn_id, MIN(seq) AS seq
        FROM jeongu_workflow_step_threads
        WHERE run_id = ${target.workflowRunId} AND step_name = ${target.step}
          AND attempt = ${target.attempt}
        GROUP BY thread_id, environment_id, turn_id
      ) AS link
      LEFT JOIN orchestration_v2_projection_runs r
        ON link.environment_id IS NULL AND r.run_id = link.turn_id
          AND r.thread_id = link.thread_id
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = r.thread_id AND t.deleted_at IS NULL
          )
      ORDER BY link.seq
      LIMIT ${RUN_DIAGNOSTICS_PAGE_SIZE + 1}
    `.pipe(NodeSqliteClient.readOnly);
    if (step === undefined || (links.length === 0 && target.attempt > step.attempts)) {
      return yield* unavailable;
    }
    const shown = links.slice(0, RUN_DIAGNOSTICS_PAGE_SIZE);
    const runs = yield* decodeWorkflowRuns(
      shown.flatMap((link) =>
        link.run_id === null
          ? []
          : [{ threadId: link.thread_id, runId: link.run_id, status: link.status }],
      ),
    );
    const elsewhere = shown.some((link) => link.elsewhere === 1);
    const unverified = shown.some((link) => link.elsewhere === 0 && link.run_id === null);
    const gaps: Array<RunDiagnosticsWorkflowStep["gaps"][number]> = [];
    if (step.kind !== "agent") gaps.push("no_agent_run");
    else if (links.length === 0 || unverified) gaps.push("missing_link");
    if (elsewhere) gaps.push("linked_environment");
    if (links.length > shown.length) gaps.push("truncated");
    return {
      type: "workflow_step",
      workflowRunId: target.workflowRunId,
      step: target.step,
      attempt: target.attempt,
      checkedAt: yield* DateTime.now,
      runs,
      gaps,
    } satisfies RunDiagnosticsWorkflowStep;
  });

  return RunDiagnostics.of({
    read: Effect.fn("RunDiagnostics.read")(
      function* (input, sessionLive) {
        if (!(yield* sessionLive)) return yield* unavailable;
        const { target } = input;
        if (target.type !== "workflow_step")
          return yield* readRun(target, input.cursor, sessionLive);
        if (input.cursor !== undefined) return yield* unavailable;
        yield* readWorkflowStep(target);
        if (!(yield* sessionLive)) return yield* unavailable;
        return yield* readWorkflowStep(target);
      },
      (effect) =>
        effect.pipe(
          // One answer for a wrong, deleted, foreign or unreadable selection.
          Effect.mapError(() => unavailable),
          Effect.timeoutOrElse({
            duration: RUN_DIAGNOSTICS_TIMEOUT_MS,
            orElse: () => Effect.fail(new RunDiagnosticsError({ reason: "timeout" })),
          }),
        ),
    ),
  });
});

export const layer = Layer.effect(RunDiagnostics, make);
