import { EventId, RunAttemptId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RunDiagnosticsOperation,
  RunDiagnosticsUncommittedOutcome,
} from "@t3tools/contracts/runDiagnostics";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";

export const RUN_DIAGNOSTICS_FILENAME = "run-diagnostics.sqlite";
const RUN_DIAGNOSTICS_RETENTION = Duration.hours(24);
export const RUN_DIAGNOSTICS_MAX_RECORDS = 32_768;
export const RUN_DIAGNOSTICS_MAX_BYTES = 32 * 1024 * 1024;
export const RUN_DIAGNOSTICS_MAX_QUEUED = 2_048;

const APPLICATION_ID = 0x4a475244;
const SCHEMA_VERSION = 1;
const PAGE_BYTES = 4_096;
// The database gets three quarters. Small transactions and early checkpoints keep the WAL and its
// shared-memory file well inside the rest.
const MAX_DATABASE_PAGES = (RUN_DIAGNOSTICS_MAX_BYTES * 3) / 4 / PAGE_BYTES;
const CHECKPOINT_PAGES = 256;
const WRITE_ROWS = 128;
const WRITE_RESERVE_PAGES = 4 * WRITE_ROWS;
const REMOVE_ROWS = 256;
// Longer keys are refused rather than cut: a truncated key could match another run.
const MAX_KEY_LENGTH = 512;
const FLUSH_DELAY = Duration.millis(250);
const IDLE_PRUNE_INTERVAL = Duration.minutes(15);
const MAX_ANCHORED_THREADS = 1_024;
// Only another program can hold the file's lock. One read can wait this long several times over.
const BUSY_TIMEOUT_MS = 100;
const SHUTDOWN_FLUSH_TIMEOUT = Duration.seconds(2);
const RETENTION_MS = Duration.toMillis(RUN_DIAGNOSTICS_RETENTION);

export interface RunTrace {
  readonly traceId: string;
  readonly spanId: string;
  readonly localOnly: boolean;
  readonly durationUs: number;
}

/** A thread's committed event that shows where in its history something was observed. */
export interface EventAnchor {
  readonly sequence: number;
  readonly eventId: EventId;
}
/** Stands in until the thread's newest event is looked up. `before` is its first commit since. */
interface UnknownAnchor {
  before: number;
}

type QueuedEntry =
  | { readonly entry: TraceLinkEntry }
  | { readonly entry: UncommittedEntry; readonly anchor: EventAnchor | UnknownAnchor };

interface EntryBase {
  readonly trace: RunTrace;
  readonly recordedAt: number;
  /** Evicted and dropped before starts, failures and finishes. */
  readonly routine: boolean;
}
export interface TraceLinkEntry extends EntryBase {
  readonly type: "link";
  readonly eventId: EventId;
}
export interface UncommittedEntry extends EntryBase {
  readonly type: "uncommitted";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId | null;
  /** An operation on several attempts has an entry for each, and one more that stands for the run. */
  readonly forRun: boolean;
  readonly operation: RunDiagnosticsOperation;
  readonly outcome: RunDiagnosticsUncommittedOutcome;
}
export type RunTraceEntry = TraceLinkEntry | UncommittedEntry;

export interface UncommittedRecord extends Omit<UncommittedEntry, "type" | "routine" | "forRun"> {
  readonly id: number;
  readonly anchor: EventAnchor;
}

export class RunDiagnosticsStore extends Context.Service<
  RunDiagnosticsStore,
  {
    /** Queues an entry in memory. Never waits; when the queue is full, one is dropped and counted as a gap. */
    readonly offer: (entry: RunTraceEntry) => void;
    /** A thread's newest event, which places its later uncommitted entries in its history. */
    readonly committed: (threadId: ThreadId, anchor: EventAnchor) => void;
    /** Writes everything queued. Each read below does this first. */
    readonly flush: Effect.Effect<void>;
    /** When recording last had a gap, or undefined while the store cannot be read. */
    readonly recordedSince: Effect.Effect<number | undefined>;
    readonly links: (
      eventIds: ReadonlyArray<EventId>,
    ) => Effect.Effect<ReadonlyMap<string, RunTrace>>;
    /** Newest first, below `before`. Each row's anchor still has to be checked against the event log. */
    readonly uncommitted: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId | null;
      readonly before: { readonly sequence: number; readonly id: number };
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<UncommittedRecord>>;
  }
>()("t3/jeongu/RunDiagnosticsStore") {}

class UnrecognizedStoreError extends Schema.TaggedError<UnrecognizedStoreError>()(
  "UnrecognizedStoreError",
  {},
) {}

interface TraceRow {
  readonly trace_id: string;
  readonly span_id: string;
  readonly local_only: number;
  readonly duration_us: number;
}
const traceOf = (row: TraceRow): RunTrace => ({
  traceId: row.trace_id,
  spanId: row.span_id,
  localOnly: row.local_only === 1,
  durationUs: row.duration_us,
});

const keysOf = (entry: RunTraceEntry): ReadonlyArray<string> => [
  entry.trace.traceId,
  entry.trace.spanId,
  ...(entry.type === "link"
    ? [entry.eventId]
    : [entry.threadId, entry.runId, entry.attemptId ?? ""]),
];

const createSchema = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, now: number) {
  yield* sql.unsafe(`PRAGMA page_size = ${PAGE_BYTES}`);
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE trace_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT,
          thread_id TEXT,
          run_id TEXT,
          attempt_id TEXT,
          for_run INTEGER,
          operation TEXT,
          outcome TEXT,
          anchor_sequence INTEGER,
          anchor_event_id TEXT,
          trace_id TEXT NOT NULL,
          span_id TEXT NOT NULL,
          local_only INTEGER NOT NULL,
          duration_us INTEGER NOT NULL,
          routine INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          CHECK ((event_id IS NULL) = (run_id IS NOT NULL))
        ) STRICT
      `;
      yield* sql`
        CREATE UNIQUE INDEX trace_records_event ON trace_records (event_id)
        WHERE event_id IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX trace_records_run ON trace_records (run_id, anchor_sequence, id)
        WHERE run_id IS NOT NULL
      `;
      yield* sql`CREATE INDEX trace_records_age ON trace_records (routine DESC, expires_at)`;
      yield* sql`
        CREATE TABLE recording (
          only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
          recorded_since INTEGER NOT NULL,
          stopped_cleanly INTEGER NOT NULL
        ) STRICT
      `;
      yield* sql`INSERT INTO recording VALUES (1, ${now}, 1)`;
      yield* sql.unsafe(`PRAGMA application_id = ${APPLICATION_ID}`);
      yield* sql.unsafe(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }),
  );
});

/** Opens the file, or fails and leaves it exactly as it was: an unreadable one is never replaced. */
const open = Effect.fnUntraced(function* (filename: string, scope: Scope.Scope, now: number) {
  const context = yield* Layer.buildWithScope(
    // The worker keeps a slow or locked disk off the event loop.
    NodeSqliteClient.layer({ filename, writerWorker: true }),
    scope,
  );
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`PRAGMA busy_timeout = 1000`;
  const tables = yield* sql`SELECT 1 FROM sqlite_schema LIMIT 1`;
  if (tables.length === 0) yield* createSchema(sql, now);
  const [application] = yield* sql<{ readonly application_id: number }>`PRAGMA application_id`;
  const [version] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
  const [check] = yield* sql<{ readonly quick_check: string }>`PRAGMA quick_check(1)`;
  if (
    application?.application_id !== APPLICATION_ID ||
    version?.user_version !== SCHEMA_VERSION ||
    check?.quick_check !== "ok"
  ) {
    return yield* new UnrecognizedStoreError({});
  }
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql.unsafe(`PRAGMA max_page_count = ${MAX_DATABASE_PAGES}`);
  yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${CHECKPOINT_PAGES}`);
  yield* sql.unsafe(`PRAGMA journal_size_limit = ${CHECKPOINT_PAGES * PAGE_BYTES}`);
  const [recording] = yield* sql<{
    readonly recorded_since: number;
    readonly stopped_cleanly: number;
  }>`SELECT recorded_since, stopped_cleanly FROM recording`;
  const [stored] = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM trace_records
  `;
  // Without a clean stop, whatever was still queued then is gone.
  const recordedSince = recording?.stopped_cleanly === 1 ? recording.recorded_since : now;
  yield* sql`UPDATE recording SET recorded_since = ${recordedSince}, stopped_cleanly = 0`;
  yield* sql.unsafe(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return { sql, recordedSince, count: stored?.count ?? 0 };
});

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const application = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;

  const wake = yield* Queue.sliding<void>(1);
  const lock = yield* Semaphore.make(1);
  const opened = yield* Deferred.make<SqlClient.SqlClient | undefined>();
  let queued: Array<QueuedEntry> = [];
  // The threads used last. Another thread's event would not do: deleting that thread removes it.
  const anchors = new Map<ThreadId, EventAnchor | UnknownAnchor>();
  let stopped = false;
  let count = 0;
  let recordedSince = 0;
  const markGap = (at: number) => {
    recordedSince = Math.max(recordedSince, at);
  };

  const anchorAt = <A extends EventAnchor | UnknownAnchor>(threadId: ThreadId, anchor: A): A => {
    anchors.delete(threadId);
    anchors.set(threadId, anchor);
    const [oldest] = anchors.keys();
    if (anchors.size > MAX_ANCHORED_THREADS && oldest !== undefined) anchors.delete(oldest);
    return anchor;
  };

  const offer: RunDiagnosticsStore["Service"]["offer"] = (entry) => {
    if (stopped) return;
    if (keysOf(entry).some((key) => key.length > MAX_KEY_LENGTH)) return markGap(entry.recordedAt);
    if (queued.length >= RUN_DIAGNOSTICS_MAX_QUEUED) {
      markGap(entry.recordedAt);
      const routine = entry.routine ? -1 : queued.findIndex((held) => held.entry.routine);
      if (routine === -1) return;
      queued.splice(routine, 1);
    }
    queued.push(
      entry.type === "link"
        ? { entry }
        : {
            entry,
            anchor: anchorAt(
              entry.threadId,
              anchors.get(entry.threadId) ?? { before: Number.MAX_SAFE_INTEGER },
            ),
          },
    );
    Queue.offerUnsafe(wake, undefined);
  };

  const remove = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, expiredBy?: number) {
    const chosen =
      expiredBy === undefined
        ? sql`SELECT id FROM trace_records ORDER BY routine DESC, expires_at LIMIT ${REMOVE_ROWS}`
        : sql`
            SELECT id FROM trace_records WHERE routine IN (0, 1) AND expires_at <= ${expiredBy}
            LIMIT ${REMOVE_ROWS}
          `;
    const removed = yield* sql<{ readonly expires_at: number }>`
      DELETE FROM trace_records WHERE id IN (${chosen}) RETURNING expires_at
    `;
    count -= removed.length;
    return removed.reduce((latest, row) => Math.max(latest, row.expires_at), 0);
  });

  const prune = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
    const now = yield* Clock.currentTimeMillis;
    while ((yield* remove(sql, now)) > 0);
  });

  const makeRoom = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, rows: number) {
    while (count > 0) {
      const [pages] = yield* sql<{ readonly used: number }>`
        SELECT page_count - freelist_count AS used FROM pragma_page_count, pragma_freelist_count
      `;
      if (
        count + rows <= RUN_DIAGNOSTICS_MAX_RECORDS &&
        (pages?.used ?? 0) + WRITE_RESERVE_PAGES <= MAX_DATABASE_PAGES
      )
        return;
      markGap((yield* remove(sql)) - RETENTION_MS);
    }
  });

  const findAnchor = (threadId: ThreadId, { before }: UnknownAnchor) =>
    application<{ readonly sequence: number; readonly event_id: string }>`
      SELECT sequence, event_id FROM orchestration_events
        INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = ${threadId} AND sequence < ${before}
      ORDER BY sequence DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([row]) => ({
        sequence: row?.sequence ?? 0,
        eventId: EventId.make(row?.event_id ?? "unknown"),
      })),
    );

  const write = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    batch: Arr.NonEmptyReadonlyArray<QueuedEntry>,
  ) {
    yield* prune(sql);
    yield* makeRoom(sql, batch.length);
    const found = new Map<UnknownAnchor, EventAnchor>();
    for (const held of batch) {
      if (!("anchor" in held) || "eventId" in held.anchor || found.has(held.anchor)) continue;
      found.set(held.anchor, yield* findAnchor(held.entry.threadId, held.anchor));
    }
    const rows = Arr.map(batch, (held) => {
      const { trace, routine, recordedAt } = held.entry;
      const link = "anchor" in held ? undefined : held.entry;
      const uncommitted = "anchor" in held ? held.entry : undefined;
      const anchor =
        "anchor" in held && ("eventId" in held.anchor ? held.anchor : found.get(held.anchor));
      return {
        event_id: link?.eventId ?? null,
        thread_id: uncommitted?.threadId ?? null,
        run_id: uncommitted?.runId ?? null,
        attempt_id: uncommitted?.attemptId ?? null,
        for_run: uncommitted === undefined ? null : uncommitted.forRun ? 1 : 0,
        operation: uncommitted?.operation ?? null,
        outcome: uncommitted?.outcome ?? null,
        anchor_sequence: anchor ? anchor.sequence : null,
        anchor_event_id: anchor ? anchor.eventId : null,
        trace_id: trace.traceId,
        span_id: trace.spanId,
        local_only: trace.localOnly ? 1 : 0,
        duration_us: trace.durationUs,
        routine: routine ? 1 : 0,
        expires_at: recordedAt + RETENTION_MS,
      };
    });
    const inserted = yield* sql.withTransaction(
      sql<{ readonly id: number }>`
        INSERT INTO trace_records ${sql.insert(rows)} ON CONFLICT DO NOTHING RETURNING id
      `,
    );
    count += inserted.length;
  });

  let warned = false;
  const recordLoss = Effect.gen(function* () {
    markGap(yield* Clock.currentTimeMillis);
    if (warned) return;
    warned = true;
    yield* Effect.logWarning("Some run diagnostics could not be saved on this machine.");
  });

  // A failed batch takes the rest of the queue with it as one recorded gap. Trying each of them
  // against a locked file or a bad disk would keep readers and shutdown waiting for every one.
  const writeQueued = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
    while (true) {
      const batch = queued.splice(0, WRITE_ROWS);
      if (!Arr.isArrayNonEmpty(batch)) return;
      const exit = yield* Effect.exit(write(sql, batch));
      if (Exit.isSuccess(exit)) continue;
      queued = [];
      return yield* recordLoss;
    }
  });
  // A request to the file always runs to its end. In a fiber of its own, whoever waits can stop.
  const apart = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkDetach(request), Fiber.join);
  const flush = Deferred.await(opened).pipe(
    Effect.flatMap((sql) =>
      sql === undefined ? Effect.void : apart(lock.withPermits(1)(writeQueued(sql))),
    ),
    Effect.withTracerEnabled(false),
  );

  const shutdown = Effect.gen(function* () {
    stopped = true;
    yield* flush;
    const sql = yield* Deferred.await(opened);
    if (sql === undefined) return;
    yield* sql`UPDATE recording SET recorded_since = ${recordedSince}, stopped_cleanly = 1`;
  }).pipe(
    Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT),
    // A write that outlasts the wait ends with the batch in hand.
    Effect.ensuring(
      Effect.sync(() => {
        queued = [];
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.ignoreCause,
  );

  yield* Effect.gen(function* () {
    const directory = path.join(stateDir, "caches");
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    const client = yield* Scope.fork(scope);
    const store = yield* open(
      path.join(directory, RUN_DIAGNOSTICS_FILENAME),
      client,
      yield* Clock.currentTimeMillis,
      // A refused file is let go now, not when the server stops.
    ).pipe(Effect.onError((cause) => Scope.close(client, Exit.failCause(cause))));
    count = store.count;
    markGap(store.recordedSince);
    // Added after the client, so it runs while the client is still open.
    yield* Scope.addFinalizer(scope, shutdown);
    yield* Deferred.succeed(opened, store.sql);
    while (true) {
      yield* prune(store.sql).pipe(lock.withPermits(1), Effect.ignoreCause);
      yield* Queue.take(wake).pipe(
        Effect.andThen(Effect.sleep(FLUSH_DELAY)),
        Effect.timeoutOption(IDLE_PRUNE_INTERVAL),
      );
      yield* flush;
    }
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.void;
      stopped = true;
      queued = [];
      return Effect.logWarning("Run diagnostics storage is unavailable. Runs are not affected.");
    }),
    Effect.ensuring(Deferred.succeed(opened, undefined)),
    Effect.withTracerEnabled(false),
    Effect.forkScoped,
  );

  // Reads fail empty: the event log still answers, and `recordedSince` reports the gap.
  const read = Effect.fnUntraced(
    function* <A>(
      use: (sql: SqlClient.SqlClient, now: number) => Effect.Effect<A, SqlError.SqlError>,
    ) {
      yield* flush;
      const sql = yield* Deferred.await(opened);
      return sql === undefined ? undefined : yield* apart(use(sql, yield* Clock.currentTimeMillis));
    },
    (effect) =>
      effect.pipe(
        Effect.withTracerEnabled(false),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.undefined,
        ),
      ),
  );
  // An expiry further out than the retention was written under another clock.
  const readable = (sql: SqlClient.SqlClient, now: number) =>
    sql`expires_at > ${now} AND expires_at <= ${now + RETENTION_MS}`;

  return RunDiagnosticsStore.of({
    offer,
    committed: (threadId, anchor) => {
      const held = anchors.get(threadId);
      if (held !== undefined && "before" in held) held.before = anchor.sequence;
      anchorAt(threadId, anchor);
    },
    flush,
    recordedSince: read((sql, now) =>
      Effect.as(sql`SELECT 1 FROM recording`, Math.max(recordedSince, now - RETENTION_MS)),
    ),
    links: Effect.fnUntraced(function* (eventIds) {
      if (eventIds.length === 0) return new Map();
      const links = yield* read((sql, now) =>
        Effect.map(
          sql<TraceRow & { readonly event_id: string }>`
            SELECT event_id, trace_id, span_id, local_only, duration_us FROM trace_records
            WHERE ${sql.in("event_id", eventIds)} AND ${readable(sql, now)}
          `,
          (rows) => new Map(rows.map((row) => [row.event_id, traceOf(row)])),
        ),
      );
      return links ?? new Map();
    }),
    uncommitted: Effect.fnUntraced(function* ({ threadId, runId, attemptId, before, limit }) {
      const rows = yield* read((sql, now) =>
        Effect.map(
          sql<
            TraceRow & {
              readonly id: number;
              readonly attempt_id: string | null;
              readonly operation: RunDiagnosticsOperation;
              readonly outcome: RunDiagnosticsUncommittedOutcome;
              readonly anchor_sequence: number;
              readonly anchor_event_id: string;
              readonly expires_at: number;
            }
          >`
            SELECT id, attempt_id, operation, outcome, anchor_sequence, anchor_event_id,
              trace_id, span_id, local_only, duration_us, expires_at
            FROM trace_records
            WHERE run_id = ${runId} AND thread_id = ${threadId}
              AND (anchor_sequence, id) < (${before.sequence}, ${before.id})
              AND ${attemptId === null ? sql`for_run = 1` : sql`attempt_id = ${attemptId}`}
              AND ${readable(sql, now)}
            ORDER BY anchor_sequence DESC, id DESC
            LIMIT ${limit}
          `,
          (rows) =>
            rows.map((row) => ({
              id: row.id,
              threadId,
              runId,
              attemptId: row.attempt_id === null ? null : RunAttemptId.make(row.attempt_id),
              operation: row.operation,
              outcome: row.outcome,
              trace: traceOf(row),
              recordedAt: row.expires_at - RETENTION_MS,
              anchor: {
                sequence: row.anchor_sequence,
                eventId: EventId.make(row.anchor_event_id),
              },
            })),
        ),
      );
      return rows ?? [];
    }),
  });
});

export const layer = Layer.effect(RunDiagnosticsStore, make);
