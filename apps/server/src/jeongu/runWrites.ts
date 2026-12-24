import type { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type {
  RunDiagnosticsOperation,
  RunDiagnosticsUncommittedOutcome,
} from "@t3tools/contracts/runDiagnostics";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import type * as RunDiagnosticsStore from "./RunDiagnosticsStore.ts";

interface RunWriteTarget {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId | null;
}

/** What a write's transaction body did. `skipped`: it chose to save nothing, which is a success. */
export interface RunWriteDecision {
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  readonly skipped: boolean;
}

/** One operation, recorded once: however it ends, only the first outcome counts. */
export interface RunWrite {
  /** `sharedCommit`: other writes commit with this one, so its duration ends here. */
  readonly decided: (decision: RunWriteDecision, sharedCommit: boolean) => Effect.Effect<void>;
  readonly settled: (outcome: "committed" | "rolled_back" | "indeterminate") => Effect.Effect<void>;
  /** `undecided`: what a failure means once the body itself had succeeded. */
  readonly failed: (
    cause: Cause.Cause<unknown>,
    undecided: "rolled_back" | "indeterminate",
  ) => Effect.Effect<void>;
}

const targetOf = (event: OrchestrationV2DomainEvent): RunWriteTarget | undefined => {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return { threadId: event.threadId, runId: event.payload.id, attemptId: null };
    case "run-attempt.created":
    case "run-attempt.updated":
      return {
        threadId: event.threadId,
        runId: event.payload.runId,
        attemptId: event.payload.id,
      };
    default:
      return undefined;
  }
};

/** Starts, failures and finishes outlast the other changes when space runs out. */
const isRoutine = (event: OrchestrationV2DomainEvent): boolean => {
  switch (event.type) {
    case "run.created":
    case "run-attempt.created":
      return false;
    case "run.updated":
      return ["preparing", "queued", "starting", "waiting"].includes(event.payload.status);
    case "run-attempt.updated":
      return event.payload.status === "pending";
    default:
      return true;
  }
};

const TRACE_ID = /^(?!0+$)[0-9a-f]{32}$/;
const SPAN_ID = /^(?!0+$)[0-9a-f]{16}$/;

/** The operation's own span, or one that lives only here when tracing gave it none to use. */
const traceOf = (span: Option.Option<Tracer.Span>, startTime: bigint) => {
  if (
    Option.isSome(span) &&
    span.value.sampled &&
    TRACE_ID.test(span.value.traceId) &&
    SPAN_ID.test(span.value.spanId)
  ) {
    return { traceId: span.value.traceId, spanId: span.value.spanId, localOnly: false };
  }
  const local = new Tracer.NativeSpan({
    name: "run-diagnostics",
    parent: Option.none(),
    annotations: Context.empty(),
    links: [],
    startTime,
    kind: "internal",
    sampled: true,
  });
  return { traceId: local.traceId, spanId: local.spanId, localOnly: true };
};

/**
 * Records trace details of run and attempt writes in the local store, never on spans, logs or
 * metrics, all of which can leave the machine.
 */
export const makeRunWrites = (
  store: RunDiagnosticsStore.RunDiagnosticsStore["Service"] | undefined,
) => {
  const begin = Effect.fnUntraced(function* (input: {
    readonly operation: RunDiagnosticsOperation;
    /** The run and attempt a guarded write checks. Other writes are matched by their events. */
    readonly guard?: RunWriteTarget | undefined;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }): Effect.fn.Return<RunWrite | undefined> {
    if (store === undefined) return undefined;
    const { events, guard, operation } = input;
    if (guard === undefined && !events.some((event) => targetOf(event) !== undefined)) {
      return undefined;
    }
    const clock = yield* Clock.Clock;
    const startedAt = clock.monotonicTimeNanosUnsafe();
    const ids = traceOf(yield* Effect.option(Effect.currentSpan), startedAt);
    let durationUs: number | undefined;
    let decision: RunWriteDecision | undefined;
    let recorded = false;
    const measured = () => {
      durationUs ??= Math.max(
        0,
        Math.round(Number(clock.monotonicTimeNanosUnsafe() - startedAt) / 1_000),
      );
      return { ...ids, durationUs };
    };

    const uncommitted = (outcome: RunDiagnosticsUncommittedOutcome) => {
      const runs = new Map<RunId, { threadId: ThreadId; attempts: Set<RunAttemptId> }>();
      for (const target of guard === undefined ? events.map(targetOf) : [guard]) {
        if (target === undefined) continue;
        const run = runs.get(target.runId) ?? { threadId: target.threadId, attempts: new Set() };
        if (target.attemptId !== null) run.attempts.add(target.attemptId);
        runs.set(target.runId, run);
      }
      const routine = outcome === "skipped" && events.every(isRoutine);
      const offer = (target: RunWriteTarget, forRun: boolean) =>
        store.offer({
          type: "uncommitted",
          ...target,
          forRun,
          operation,
          outcome,
          trace: measured(),
          recordedAt: clock.currentTimeMillisUnsafe(),
          routine,
        });
      for (const [runId, { threadId, attempts }] of runs) {
        const [attemptId = null, ...others] = attempts;
        if (others.length === 0) offer({ threadId, runId, attemptId }, true);
        else {
          for (const each of attempts) offer({ threadId, runId, attemptId: each }, false);
          offer({ threadId, runId, attemptId: null }, true);
        }
      }
    };
    const record = (outcome: "committed" | RunDiagnosticsUncommittedOutcome) =>
      Effect.sync(() => {
        if (recorded) return;
        recorded = true;
        // Declining to write saved nothing either way, so a later rollback changes nothing.
        if (decision?.skipped) return uncommitted("skipped");
        if (outcome !== "committed") return uncommitted(outcome);
        for (const { event } of decision?.storedEvents ?? []) {
          // A guarded update of the run's own thread counts too. Its run ID is what a read matches.
          if (
            targetOf(event) === undefined &&
            (event.type !== "provider-thread.updated" ||
              guard === undefined ||
              event.runId !== guard.runId)
          )
            continue;
          store.offer({
            type: "link",
            eventId: event.id,
            trace: measured(),
            recordedAt: clock.currentTimeMillisUnsafe(),
            routine: isRoutine(event),
          });
        }
      });

    return {
      decided: (next, sharedCommit) =>
        Effect.sync(() => {
          decision = next;
          if (sharedCommit) measured();
        }),
      settled: record,
      failed: (cause, undecided) =>
        record(
          decision !== undefined
            ? undecided
            : Cause.hasInterruptsOnly(cause)
              ? "rolled_back"
              : "failed",
        ),
    };
  });

  return {
    begin,
    /** Call after each commit, in order. */
    committed: (events: ReadonlyArray<OrchestrationV2StoredEvent>) => {
      for (const { event, sequence } of events) {
        store?.committed(event.threadId, { sequence, eventId: event.id });
      }
    },
  };
};
