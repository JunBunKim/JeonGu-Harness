import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthDiagnosticsReadScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  RUN_DIAGNOSTICS_MAX_RESPONSE_BYTES,
  RUN_DIAGNOSTICS_PAGE_SIZE,
  type RunDiagnosticsPage,
  type RunDiagnosticsRecord,
  type RunDiagnosticsResult,
  type RunDiagnosticsTarget,
} from "@t3tools/contracts/runDiagnostics";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { layerRunDiagnosticsWsRpc, RunDiagnosticsWsRpcGroup } from "../ws.ts";
import * as RunDiagnostics from "./RunDiagnostics.ts";
import * as RunDiagnosticsStore from "./RunDiagnosticsStore.ts";

const START = 1_790_000_000_000;
const threadId = ThreadId.make("thread:diagnosed");
const runId = RunId.make("run:diagnosed");
const attemptId = (ordinal: number, run: RunId = runId) =>
  RunAttemptId.make(`attempt:${run}:${ordinal}`);

/** One server process over one profile directory. Reopening the directory is a restart. */
const layerServer = (directory: string, database = SqlitePersistence.layerConfig) =>
  Layer.fresh(
    Layer.mergeAll(
      EventSink.layer,
      RunDiagnostics.layer,
      ProjectionMaintenance.layer,
      Layer.effect(WorkflowStore.WorkflowStore, WorkflowStore.make),
    ).pipe(
      Layer.provide(EventStore.layer),
      Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
      Layer.provideMerge(RunDiagnosticsStore.layer),
      Layer.provideMerge(database),
      Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
    ),
  );

const makeProfile = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "run-diagnostics-",
  });
});

interface SourceSpan {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly attributes: ReadonlyArray<string>;
}
const EVENT_SINK_SPAN = "orchestrationV2.EventSink.";
const makeSpanLog = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  /** Runs one operation and returns the span its own code opened. */
  const during = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const from = spans.length;
      const exit = yield* Effect.exit(operation);
      const span = spans
        .slice(from)
        .find(({ name }) => name.startsWith(EVENT_SINK_SPAN) && !name.endsWith("providerBatch"));
      assert.isDefined(span);
      return { exit, span: { traceId: span.traceId, spanId: span.spanId } };
    });
  const sources = (): ReadonlyArray<SourceSpan> =>
    spans.map((span) => ({
      name: span.name,
      traceId: span.traceId,
      spanId: span.spanId,
      attributes: [...span.attributes.keys()],
    }));
  return { tracer, during, sources };
};

const now = Effect.map(DateTime.now, (time) => time);
const attemptEvent = (
  id: string,
  type: "run-attempt.created" | "run-attempt.updated",
  ordinal: number,
  status: OrchestrationV2RunAttempt["status"],
  occurredAt: DateTime.Utc,
  run: RunId = runId,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type,
  threadId,
  runId: run,
  occurredAt,
  payload: {
    id: attemptId(ordinal, run),
    runId: run,
    attemptOrdinal: ordinal,
    rootNodeId: NodeId.make(`node:${run}`),
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    providerThreadId: ProviderThreadId.make("provider-thread:diagnosed"),
    providerTurnId: null,
    reason: ordinal === 1 ? "initial" : "retry",
    status,
    startedAt: status === "pending" ? null : occurredAt,
    completedAt: status === "failed" || status === "completed" ? occurredAt : null,
  },
});
const live = Effect.succeed(true);
const runTarget = { type: "run", threadId, runId } as const;
const attemptTarget = (ordinal: number) =>
  ({ type: "attempt", threadId, runId, attemptId: attemptId(ordinal) }) as const;

const pageOf = (result: RunDiagnosticsResult): RunDiagnosticsPage => {
  assert(result.type === "run");
  return result;
};
const readPage = (target: RunDiagnosticsTarget, cursor?: string) =>
  Effect.gen(function* () {
    const diagnostics = yield* RunDiagnostics.RunDiagnostics;
    return pageOf(
      yield* diagnostics.read({ target, ...(cursor === undefined ? {} : { cursor }) }, live),
    );
  });
/** A record as what it is and which span wrote it. */
const summary = (record: RunDiagnosticsRecord) => [
  record.type === "committed" ? record.eventId : `${record.outcome}:${record.operation}`,
  record.trace === null ? null : { traceId: record.trace.traceId, spanId: record.trace.spanId },
];
const startRun = (occurredAt: DateTime.Utc, run: RunId = runId, ordinal = 1) => [
  runEvent(
    `created:${run}`,
    "run.created",
    makeRun(threadId, run, occurredAt, {
      ordinal,
      status: "running",
      activeAttemptId: attemptId(1, run),
    }),
    occurredAt,
  ),
  attemptEvent(`attempt-1:${run}`, "run-attempt.created", 1, "running", occurredAt, run),
];
const createThread = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [threadCreatedEvent("thread-created", makeThread(threadId, yield* now))],
  });
});

it.layer(NodeServices.layer)("RunDiagnostics", (it) => {
  it.effect("matches each change and unsaved write to the span that made it", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      const log = makeSpanLog();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        const at = yield* now;
        const run = (id: string, fields: Parameters<typeof makeRun>[3]) =>
          runEvent(id, "run.updated", makeRun(threadId, runId, at, fields), at);
        const guard = (attempt: number, events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
          sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId(attempt),
            expectedStatus: "running",
            events,
          });
        const command = sink.commitCommand({
          commandId: CommandId.make("command:start"),
          threadId,
          commandType: "message.dispatch",
          acceptedAt: at,
          events: startRun(at),
          effects: [],
        });

        const start = yield* log.during(command);
        // A run beside it in the same thread, which no page below may mention.
        yield* sink.write({ events: startRun(at, RunId.make("run:beside"), 2) });
        const retry = yield* log.during(
          guard(1, [
            attemptEvent("attempt-1-failed", "run-attempt.updated", 1, "failed", at),
            attemptEvent("attempt-2", "run-attempt.created", 2, "running", at),
            run("retrying", { status: "running", activeAttemptId: attemptId(2) }),
          ]),
        );
        const stale = yield* log.during(guard(1, [run("stale", { status: "completed" })]));
        const providerThread = makeProviderThread(
          threadId,
          ProviderThreadId.make("provider-thread:diagnosed"),
          at,
        );
        const providerUpdate = (id: string) => ({
          ...providerThreadUpdatedEvent(id, providerThread, at),
          runId,
        });
        const guardedUpdate = yield* log.during(guard(2, [providerUpdate("root-update")]));
        // Not a guarded write of this run, so it is a provider detail and stays out.
        yield* sink.write({ events: [providerUpdate("other-update")] });
        const notOwner = yield* log.during(
          sink.writeIfProviderThreadOwner({
            providerThreadId: providerThread.id,
            runId,
            activeAttemptId: attemptId(1),
            expectedLastRunOrdinal: 1,
            events: [providerUpdate("late-update")],
          }),
        );
        // Both reuse a stored event's ID, which refuses the whole write.
        const refused = yield* log.during(
          sink.write({
            events: [
              attemptEvent("refused-attempt", "run-attempt.updated", 2, "failed", at),
              run("retrying", { status: "failed" }),
            ],
          }),
        );
        assert.isTrue(Exit.isFailure(refused.exit));
        const restart = yield* log.during(
          sink.write({
            events: [
              attemptEvent("restart-1", "run-attempt.updated", 1, "superseded", at),
              run("retrying", { status: "starting" }),
              attemptEvent("restart-3", "run-attempt.created", 3, "pending", at),
            ],
          }),
        );
        assert.isTrue(Exit.isFailure(restart.exit));
        const repeated = yield* log.during(command);
        assert.isTrue(Exit.isSuccess(repeated.exit));
        const finish = yield* log.during(
          guard(2, [
            attemptEvent("attempt-2-completed", "run-attempt.updated", 2, "completed", at),
            run("completed", { status: "completed", activeAttemptId: attemptId(2) }),
          ]),
        );

        const page = yield* readPage(runTarget);
        assert.deepStrictEqual(page.records.map(summary), [
          ["completed", finish.span],
          ["attempt-2-completed", finish.span],
          ["failed:write", restart.span],
          ["failed:write", refused.span],
          ["skipped:guarded_provider_thread", notOwner.span],
          ["root-update", guardedUpdate.span],
          ["skipped:guarded_run", stale.span],
          ["retrying", retry.span],
          ["attempt-2", retry.span],
          ["attempt-1-failed", retry.span],
          [`attempt-1:${runId}`, start.span],
          [`created:${runId}`, start.span],
        ]);
        // The restart touched two attempts, so its one record names neither.
        assert.deepStrictEqual(
          page.records.flatMap((record) => (record.type === "uncommitted" ? record.attemptId : [])),
          [null, attemptId(2), attemptId(1), attemptId(1)],
        );
        assert.isNull(page.nextCursor);
        assert.deepInclude(page.coverage, { history: "complete", traces: "complete" });
        assert.strictEqual(page.run.status, "completed");
        assert.deepStrictEqual(
          page.attempts.map(({ ordinal, status }) => [ordinal, status]),
          [
            [2, "completed"],
            [1, "failed"],
          ],
        );

        const first = yield* readPage(attemptTarget(1));
        assert.deepStrictEqual(first.records.map(summary), [
          ["failed:write", restart.span],
          ["skipped:guarded_provider_thread", notOwner.span],
          ["skipped:guarded_run", stale.span],
          ["attempt-1-failed", retry.span],
          [`attempt-1:${runId}`, start.span],
        ]);
        const second = yield* readPage(attemptTarget(2));
        assert.deepStrictEqual(second.records.map(summary), [
          ["attempt-2-completed", finish.span],
          ["failed:write", refused.span],
          ["attempt-2", retry.span],
        ]);
      }).pipe(Effect.provide(layerServer(directory)), Effect.withTracer(log.tracer));
    }),
  );

  it.effect("settles writes that share a commit by what the commit and its savepoints did", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        const at = yield* now;
        const other = RunId.make("run:other");
        yield* sink.write({ events: [...startRun(at), ...startRun(at, other, 2)] });
        const update = (id: string, run: RunId, ordinal: number) =>
          sink.write({
            events: [
              runEvent(
                id,
                "run.updated",
                makeRun(threadId, run, at, { ordinal, status: "running" }),
                at,
              ),
            ],
          });
        yield* sink.withProviderBatch(
          Effect.andThen(update("batched", runId, 1), update("batched-other", other, 2)),
        );
        yield* sink
          .withProviderBatch(Effect.andThen(update("undone", runId, 1), Effect.fail("stop")))
          .pipe(Effect.flip);

        // A deferred constraint passes every statement and fails the COMMIT itself.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE parent (id INTEGER PRIMARY KEY)`;
        yield* sql`
          CREATE TABLE child (id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)
        `;
        yield* sink
          .write({
            onlyIf: sql`INSERT INTO child VALUES (1)`.pipe(Effect.orDie, Effect.as(true)),
            events: [runEvent("unsure", "run.updated", makeRun(threadId, runId, at), at)],
          })
          .pipe(Effect.exit);

        // Hold the first snapshot's commit so the next two share one, the first of them failing.
        const node = (id: string) => ({
          type: "node.updated" as const,
          node: makeNode(threadId, NodeId.make(id), at),
        });
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const consume = (
          id: string,
          process: (
            event: ReturnType<typeof node>,
          ) => Effect.Effect<void, EventSink.EventSinkV2Error | string>,
        ) =>
          Effect.gen(function* () {
            const input = yield* Queue.unbounded<ReturnType<typeof node>>();
            yield* Queue.offer(input, node(id));
            return yield* sink
              .consumeProviderEvents(
                Stream.fromQueue(input).pipe(Stream.take(1)),
                process,
                Effect.succeed(false),
                Effect.succeed(true),
              )
              .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
          });
        const holding = yield* consume("node:holding", () =>
          Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)),
        );
        yield* Deferred.await(started);
        const failing = yield* consume("node:failing", () =>
          Effect.andThen(update("savepoint-undone", runId, 1), Effect.fail("invalid")),
        );
        const passing = yield* consume("node:passing", () =>
          Effect.asVoid(update("savepoint-kept", other, 2)),
        );
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holding);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(failing)));
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(passing)));

        const names = (page: RunDiagnosticsPage) =>
          page.records.map((record) => summary(record)[0]);
        const mine = yield* readPage(runTarget);
        assert.deepStrictEqual(names(mine), [
          "rolled_back:write",
          "indeterminate:write",
          "rolled_back:write",
          "batched",
          `attempt-1:${runId}`,
          `created:${runId}`,
        ]);
        const theirs = yield* readPage({ type: "run", threadId, runId: other });
        assert.deepStrictEqual(names(theirs), [
          "savepoint-kept",
          "batched-other",
          `attempt-1:${other}`,
          `created:${other}`,
        ]);
        const spanIds = [...mine.records, ...theirs.records].flatMap((record) =>
          record.type === "committed" && record.change === "run.created"
            ? []
            : [record.trace?.spanId],
        );
        assert.notInclude(spanIds, undefined);
      }).pipe(Effect.scoped, Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("keeps details off ordinary spans, and has its own when tracing is off", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      const operations = Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        const at = yield* now;
        yield* sink.write({ events: startRun(at) });
        yield* sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId(9),
          expectedStatus: "running",
          events: [],
        });
      });
      const withStore = makeSpanLog();
      yield* Effect.andThen(operations, readPage(runTarget)).pipe(
        Effect.provide(layerServer(directory)),
        Effect.withTracer(withStore.tracer),
      );
      const withoutStore = makeSpanLog();
      yield* operations.pipe(
        Effect.provide(
          Layer.fresh(
            EventSink.layer.pipe(
              Layer.provide(EventStore.layer),
              Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
              Layer.provide(SqlitePersistence.layerMemory),
            ),
          ),
        ),
        Effect.withTracer(withoutStore.tracer),
      );
      const shape = (log: ReturnType<typeof makeSpanLog>) =>
        log
          .sources()
          .filter(({ name }) => name.startsWith(EVENT_SINK_SPAN))
          .map(({ name, attributes }) => [name, attributes]);
      assert.deepStrictEqual(shape(withStore), shape(withoutStore));

      const untraced = yield* makeProfile;
      const page = yield* Effect.andThen(operations, readPage(runTarget)).pipe(
        Effect.provide(layerServer(untraced)),
        Effect.provideService(References.TracerEnabled, false),
      );
      assert.lengthOf(page.records, 3);
      for (const { trace } of page.records) {
        assert.isTrue(trace?.localOnly);
        assert.match(trace?.traceId ?? "", /^[0-9a-f]{32}$/);
      }
    }),
  );

  it.effect(
    "withholds evidence a restored database cannot confirm, and keeps its own changes",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeProfile;
        const path = yield* Path.Path;
        const databaseFile = path.join(directory, "userdata", "statev2.sqlite");
        const backup = path.join(directory, "backup.sqlite");
        const update = (id: string) =>
          Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            const at = yield* now;
            const [stored] = yield* sink.write({
              events: [
                runEvent(
                  id,
                  "run.updated",
                  makeRun(threadId, runId, at, {
                    status: "running",
                    activeAttemptId: attemptId(1),
                  }),
                  at,
                ),
              ],
            });
            return stored?.sequence;
          });
        const skip = Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId(9),
            expectedStatus: "running",
            events: [],
          });
        });
        const names = (page: RunDiagnosticsPage) =>
          page.records.map((record) => summary(record)[0]);

        const fs = yield* FileSystem.FileSystem;
        const before = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* createThread;
          yield* sink.write({ events: startRun(yield* now) });
          yield* skip;
          return yield* readPage(runTarget);
        }).pipe(Effect.provide(layerServer(directory)));
        yield* fs.copyFile(databaseFile, backup);

        const discarded = yield* Effect.gen(function* () {
          const restarted = yield* readPage(runTarget);
          assert.deepStrictEqual(restarted.records, before.records);
          assert.strictEqual(restarted.coverage.traces, "complete");
          const sequence = yield* update("discarded");
          yield* skip;
          return sequence;
        }).pipe(Effect.provide(layerServer(directory)));

        for (const suffix of ["-wal", "-shm"]) {
          assert.isFalse(yield* fs.exists(databaseFile + suffix));
        }
        yield* fs.copyFile(backup, databaseFile);
        yield* Effect.gen(function* () {
          assert.strictEqual(yield* update("current"), discarded);
          const page = yield* readPage(runTarget);
          assert.deepStrictEqual(names(page), ["current", ...names(before)]);
          assert.isTrue(page.coverage.unverifiedWithheld);
          assert.strictEqual(page.coverage.traces, "partial");
        }).pipe(Effect.provide(layerServer(directory)));
      }),
  );

  it.effect("places unsaved writes by their own thread, whatever happens to another", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      const names = (page: RunDiagnosticsPage) => page.records.map((record) => summary(record)[0]);
      const skip = Effect.flatMap(EventSink.EventSinkV2, (sink) =>
        sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId(9),
          expectedStatus: "running",
          events: [],
        }),
      );
      const created = [`attempt-1:${runId}`, `created:${runId}`];
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        yield* createThread;
        const at = yield* now;
        yield* sink.write({ events: startRun(at) });
        const elsewhere = ThreadId.make("thread:elsewhere");
        const thread = makeThread(elsewhere, at);
        const node = makeNode(elsewhere, NodeId.make("node:elsewhere"), at);
        yield* sink.write({
          events: [
            threadCreatedEvent("elsewhere-created", thread),
            nodeUpdatedEvent("elsewhere-busy", node, at),
          ],
        });
        yield* skip;
        yield* sink.write({
          events: [
            {
              id: EventId.make("elsewhere-deleted"),
              type: "thread.deleted",
              threadId: elsewhere,
              occurredAt: at,
              payload: { ...thread, deletedAt: at },
            },
          ],
        });
        assert.isAbove(yield* maintenance.purgeDeletedThread(elsewhere), 0);

        const page = yield* readPage(runTarget);
        assert.deepStrictEqual(names(page), ["skipped:guarded_run", ...created]);
        assert.deepInclude(page.coverage, { traces: "complete", unverifiedWithheld: false });
      }).pipe(Effect.provide(layerServer(directory)));

      // A restarted server has seen no commit of this thread before the skipped write.
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const at = yield* now;
        yield* skip;
        for (const id of ["after-skip", "later"]) {
          yield* sink.write({
            events: [runEvent(id, "run.updated", makeRun(threadId, runId, at), at)],
          });
        }
        assert.deepStrictEqual(names(yield* readPage(runTarget)), [
          "later",
          "after-skip",
          "skipped:guarded_run",
          "skipped:guarded_run",
          ...created,
        ]);
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("answers from the event log alone when the store is damaged", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const caches = path.join(directory, "userdata", "caches");
      yield* fs.makeDirectory(caches, { recursive: true });
      yield* fs.writeFile(
        path.join(caches, RunDiagnosticsStore.RUN_DIAGNOSTICS_FILENAME),
        Buffer.alloc(8_192, "damaged"),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        yield* sink.write({ events: startRun(yield* now) });
        const page = yield* readPage(runTarget);
        assert.deepStrictEqual(page.records.map(summary), [
          [`attempt-1:${runId}`, null],
          [`created:${runId}`, null],
        ]);
        assert.deepInclude(page.coverage, {
          history: "complete",
          traces: "unavailable",
          tracesSince: null,
        });
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("reports current state when pruning leaves only an older running change", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        yield* createThread;
        const at = yield* now;
        const finished = makeRun(threadId, runId, at, {
          status: "completed",
          activeAttemptId: attemptId(1),
        });
        yield* sink.write({
          events: [
            ...startRun(at),
            runEvent("running", "run.updated", { ...finished, status: "running" }, at),
            runEvent("finished", "run.updated", finished, at),
          ],
        });
        // The prune keeps the newest event of a thread, whatever it is.
        yield* sink.write({
          events: [
            nodeUpdatedEvent("later", makeNode(threadId, NodeId.make("node:later"), at), at),
          ],
        });
        yield* maintenance.pruneEventStore();
        yield* TestClock.adjust("25 hours");
        yield* maintenance.pruneEventStore();

        const page = yield* readPage(runTarget);
        assert.deepStrictEqual(
          page.records.map((record) => record.type === "committed" && record.status),
          ["running"],
        );
        assert.strictEqual(page.run.status, "completed");
        assert.strictEqual(page.coverage.history, "partial");
        assert.strictEqual(page.coverage.traces, "partial");
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("reaches every record through bounded pages, past long unrelated stretches", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* createThread;
        const at = yield* now;
        const expected = [`created:${runId}`, `attempt-1:${runId}`];
        yield* sink.write({ events: startRun(at) });
        const update = Effect.fnUntraced(function* (index: number) {
          const id = `update:${index}`;
          yield* sink.write({
            events: [
              runEvent(
                id,
                "run.updated",
                makeRun(threadId, runId, at, {
                  status: "running",
                  activeAttemptId: attemptId(1),
                }),
                at,
              ),
            ],
          });
          expected.push(id);
          if (index % 3 !== 0) return;
          yield* sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId(9),
            expectedStatus: "running",
            events: [],
          });
          expected.push("skipped:guarded_run");
        });
        for (let index = 0; index < 30; index++) yield* update(index);
        yield* sql`
          WITH RECURSIVE streamed(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM streamed WHERE n < 70000)
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          )
          SELECT 'streamed:' || n, 'thread', ${threadId}, 1000000 + n, 'message.updated',
            '2026-12-22T00:00:00.000Z', 'provider', '{}', '{}', 2
          FROM streamed
        `;
        for (let index = 30; index < 33; index++) yield* update(index);

        const seen: Array<unknown> = [];
        let cursor: string | undefined;
        let short = 0;
        do {
          const page = yield* readPage(runTarget, cursor);
          assert.isAtMost(page.records.length, RUN_DIAGNOSTICS_PAGE_SIZE);
          assert.isAtMost(
            Buffer.byteLength(JSON.stringify(page)),
            RUN_DIAGNOSTICS_MAX_RESPONSE_BYTES,
          );
          assert.strictEqual(page.coverage.history, page.nextCursor === null ? "complete" : "more");
          if (page.records.length < RUN_DIAGNOSTICS_PAGE_SIZE && page.nextCursor !== null) short++;
          seen.push(...page.records.map((record) => summary(record)[0]));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        assert.deepStrictEqual(seen, expected.toReversed());
        assert.isAbove(short, 0, "the stretch without records ends a page early");
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("refuses every unreadable selection in the same words", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const diagnostics = yield* RunDiagnostics.RunDiagnostics;
        yield* createThread;
        const at = yield* now;
        const other = RunId.make("run:other");
        yield* sink.write({ events: [...startRun(at), ...startRun(at, other, 2)] });
        for (let index = 0; index < RUN_DIAGNOSTICS_PAGE_SIZE; index++) {
          yield* sink.write({
            events: [runEvent(`more:${index}`, "run.updated", makeRun(threadId, runId, at), at)],
          });
        }
        const { nextCursor } = yield* readPage(runTarget);
        assert.isNotNull(nextCursor);

        let checks = 0;
        const endsMeanwhile = Effect.sync(() => ++checks === 1);
        const elsewhere = ThreadId.make("thread:elsewhere");
        const refusals: ReadonlyArray<
          readonly [string, RunDiagnosticsTarget, string | undefined, Effect.Effect<boolean>]
        > = [
          ["ended session", runTarget, undefined, Effect.succeed(false)],
          ["session ended meanwhile", runTarget, undefined, endsMeanwhile],
          ["unknown run", { ...runTarget, runId: RunId.make("run:none") }, undefined, live],
          ["another thread's run", { ...runTarget, threadId: elsewhere }, undefined, live],
          [
            "another run's attempt",
            { ...attemptTarget(1), attemptId: attemptId(1, other) },
            undefined,
            live,
          ],
          ["another run's cursor", { ...runTarget, runId: other }, nextCursor, live],
          ["an attempt's cursor", attemptTarget(1), nextCursor, live],
          ["no cursor at all", runTarget, "0", live],
        ];
        const answers = yield* Effect.forEach(refusals, ([, target, cursor, session]) =>
          diagnostics
            .read({ target, ...(cursor === undefined ? {} : { cursor }) }, session)
            .pipe(Effect.flip),
        );
        const thread = makeThread(threadId, at, { deletedAt: at });
        yield* sink.write({
          events: [
            {
              id: EventId.make("thread-deleted"),
              type: "thread.deleted",
              threadId,
              occurredAt: at,
              payload: thread,
            },
          ],
        });
        answers.push(yield* diagnostics.read({ target: runTarget }, live).pipe(Effect.flip));
        assert.deepStrictEqual(
          answers.map((answer) => JSON.stringify(answer)),
          answers.map(() => '{"_tag":"RunDiagnosticsError","reason":"unavailable"}'),
        );
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );

  it.effect("answers a live session that holds both read permissions, without tracing it", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      const log = makeSpanLog();
      const sessionLayer = SessionStore.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:diagnosed")),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sessions = yield* SessionStore.SessionStore;
        yield* createThread;
        yield* sink.write({ events: startRun(yield* now) });
        const session = yield* sessions.issue({ subject: "one-time-token" });
        const read = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
          Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(RunDiagnosticsWsRpcGroup).pipe(
              Effect.provide(
                Layer.mergeAll(
                  layerRunDiagnosticsWsRpc(session.sessionId),
                  RpcAuthorization.layer(scopes),
                  RpcInstrumentation.makeRpcInstrumentationLayer({
                    userAgent: undefined,
                    surface: undefined,
                  }),
                ),
              ),
            );
            return yield* client[WS_METHODS.diagnosticsGetRunDiagnostics]({ target: runTarget });
          }).pipe(Effect.scoped);
        const both = [AuthOrchestrationReadScope, AuthDiagnosticsReadScope];

        assert.lengthOf(pageOf(yield* read(both).pipe(Effect.withTracer(log.tracer))).records, 2);
        // The in-memory transport traces its own calls, which the server's socket turns off.
        assert.deepStrictEqual(
          log.sources().filter(({ name }) => name !== WS_METHODS.diagnosticsGetRunDiagnostics),
          [],
        );
        for (const [held, missing] of [
          [AuthOrchestrationReadScope, AuthDiagnosticsReadScope],
          [AuthDiagnosticsReadScope, AuthOrchestrationReadScope],
        ] as const) {
          assert.deepInclude(yield* read([held]).pipe(Effect.flip), {
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: missing,
          });
        }
        yield* sessions.revoke(session.sessionId);
        assert.deepInclude(yield* read(both).pipe(Effect.flip), { reason: "unavailable" });
      }).pipe(Effect.provide(sessionLayer.pipe(Layer.provideMerge(layerServer(directory)))));
    }),
  );

  it.effect("resolves a workflow step attempt to the runs that attempt recorded", () =>
    Effect.gen(function* () {
      const directory = yield* makeProfile;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const workflows = yield* WorkflowStore.WorkflowStore;
        const diagnostics = yield* RunDiagnostics.RunDiagnostics;
        yield* createThread;
        const at = yield* now;
        const first = RunId.make("run:step:first");
        const retried = RunId.make("run:step:retried");
        const corrected = RunId.make("run:step:corrected");
        yield* sink.write({
          events: [first, retried, corrected].flatMap((run, index) => startRun(at, run, index + 1)),
        });
        yield* sql`
          INSERT INTO workflow_runs (run_id, workflow, idempotency_key, version, engine_tag, title,
            status, detail, pauses, held, input_json, started_at, updated_at)
          VALUES ('workflow:1', 'w', 'k', 1, 'e', 't', 'running', NULL, 0, 0, '{}',
            '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')
        `;
        const turn = (run: string, environment: string | null = null) =>
          workflows.stepThread("workflow:1", "review", threadId, environment, run);
        yield* workflows.stepStarted("workflow:1", "review", "agent");
        yield* turn(first);
        yield* workflows.stepStarted("workflow:1", "review", "agent");
        yield* turn(retried);
        // A correction runs in the same attempt, and watching it again records it twice.
        yield* turn(corrected);
        yield* turn(corrected);
        yield* workflows.stepStarted("workflow:1", "review", "agent");
        yield* turn("run:remote", "environment:other");
        yield* turn("run:gone");

        const step = (attempt: number, name = "review", cursor?: string) =>
          diagnostics
            .read(
              {
                target: { type: "workflow_step", workflowRunId: "workflow:1", step: name, attempt },
                ...(cursor === undefined ? {} : { cursor }),
              },
              live,
            )
            .pipe(
              Effect.map((result) => {
                assert(result.type === "workflow_step");
                return [result.runs.map((run) => run.runId), result.gaps];
              }),
            );
        assert.deepStrictEqual(yield* step(1), [[first], []]);
        assert.deepStrictEqual(yield* step(2), [[retried, corrected], []]);
        assert.deepStrictEqual(yield* step(3), [[], ["missing_link", "linked_environment"]]);
        assert.strictEqual((yield* step(4).pipe(Effect.flip)).reason, "unavailable");
        assert.strictEqual((yield* step(1, "other").pipe(Effect.flip)).reason, "unavailable");
        assert.strictEqual((yield* step(1, "review", "0").pipe(Effect.flip)).reason, "unavailable");
      }).pipe(Effect.provide(layerServer(directory)));
    }),
  );
});
