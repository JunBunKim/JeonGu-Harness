import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RunDiagnosticsStore from "./RunDiagnosticsStore.ts";

const threadId = ThreadId.make("thread:store");
const runId = RunId.make("run:store");
const START = 1_790_000_000_000;
const trace = { traceId: "a".repeat(32), spanId: "b".repeat(16), localOnly: false, durationUs: 5 };

const link = (id: string, recordedAt: number, routine = false) =>
  ({ type: "link", eventId: EventId.make(id), trace, recordedAt, routine }) as const;
const skipped = (recordedAt: number, key: string = runId, routine = false) =>
  ({
    type: "uncommitted",
    threadId,
    runId: RunId.make(key),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    forRun: true,
    operation: "guarded_run",
    outcome: "skipped",
    trace,
    recordedAt,
    routine,
  }) as const;
const newestSkipped = {
  threadId,
  runId,
  attemptId: null,
  before: { sequence: Number.MAX_SAFE_INTEGER, id: 0 },
  limit: 5,
};

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: "run-diagnostics-store-",
  });
  const path = yield* Path.Path;
  const file = path.join(directory, "userdata", "caches", "run-diagnostics.sqlite");
  /** One server process: the layer opens the file, and closing it is an orderly stop. */
  const server = <A, E>(
    use: (store: RunDiagnosticsStore.RunDiagnosticsStore["Service"]) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(RunDiagnosticsStore.RunDiagnosticsStore, use).pipe(
      Effect.provide(
        Layer.fresh(RunDiagnosticsStore.layer).pipe(
          Layer.provide(ServerConfig.layerTest(directory, directory)),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    );
  const bytes = Effect.gen(function* () {
    let total = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      const info = yield* fs.stat(file + suffix).pipe(Effect.catch(() => Effect.undefined));
      if (info !== undefined) total += Number(info.size);
    }
    return total;
  });
  const records = () => {
    const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
    const row = database.prepare("SELECT COUNT(*) AS count FROM trace_records").get();
    database.close();
    return Number(row?.["count"]);
  };
  return { file, server, bytes, records };
});

it.layer(NodeServices.layer)("RunDiagnosticsStore", (it) => {
  it.effect("keeps trace details across a restart for a day, and reports an unclean stop", () =>
    Effect.gen(function* () {
      const { file, server, records } = yield* setup;
      yield* server((store) =>
        Effect.gen(function* () {
          store.committed(threadId, { sequence: 7, eventId: EventId.make("event:7") });
          store.offer(link("event:7", START));
          store.offer(skipped(START));
          yield* store.flush;
        }),
      );
      const read = (store: RunDiagnosticsStore.RunDiagnosticsStore["Service"]) =>
        Effect.gen(function* () {
          return {
            link: (yield* store.links([EventId.make("event:7")])).get("event:7"),
            skipped: yield* store.uncommitted(newestSkipped),
            since: yield* store.recordedSince,
          };
        });

      yield* TestClock.adjust("23 hours");
      const kept = yield* server(read);
      assert.deepStrictEqual(kept.link, trace);
      assert.strictEqual(kept.skipped[0]?.recordedAt, START);
      assert.deepStrictEqual(kept.skipped[0]?.anchor, {
        sequence: 7,
        eventId: EventId.make("event:7"),
      });
      assert.strictEqual(kept.since, START);

      const database = new NodeSqlite.DatabaseSync(file);
      database.exec("UPDATE recording SET stopped_cleanly = 0");
      database.close();
      const afterCrash = yield* server(read);
      assert.deepStrictEqual(afterCrash.link, trace);
      assert.strictEqual(afterCrash.since, yield* Clock.currentTimeMillis);

      yield* TestClock.adjust("1 hour");
      const expired = yield* server(read);
      assert.isUndefined(expired.link);
      assert.deepStrictEqual(expired.skipped, []);
      assert.strictEqual(records(), 0);
    }),
  );

  it.effect("stays within its record and byte limits, dropping routine details first", () =>
    Effect.gen(function* () {
      const { server, bytes, records } = yield* setup;
      const { RUN_DIAGNOSTICS_MAX_BYTES, RUN_DIAGNOSTICS_MAX_RECORDS } = RunDiagnosticsStore;
      const fill = Effect.fnUntraced(function* (
        store: RunDiagnosticsStore.RunDiagnosticsStore["Service"],
        total: number,
        entry: (index: number) => RunDiagnosticsStore.RunTraceEntry,
      ) {
        let peak = 0;
        for (let index = 0; index < total; index++) {
          store.offer(entry(index));
          if (index % 1_024 !== 1_023 && index !== total - 1) continue;
          yield* store.flush;
          peak = Math.max(peak, yield* bytes);
        }
        return peak;
      });
      yield* server((store) =>
        Effect.gen(function* () {
          store.offer(link("event:start", START));
          const peak = yield* fill(store, RUN_DIAGNOSTICS_MAX_RECORDS + 512, (index) =>
            link(`event:routine:${index}`, START + 1 + index, true),
          );
          assert.isAtMost(records(), RUN_DIAGNOSTICS_MAX_RECORDS);
          assert.isAtMost(peak, RUN_DIAGNOSTICS_MAX_BYTES);
          const kept = yield* store.links([
            EventId.make("event:start"),
            EventId.make("event:routine:0"),
          ]);
          assert.deepStrictEqual([...kept.keys()], ["event:start"]);
          assert.isAbove((yield* store.recordedSince) ?? 0, START);

          // Failure-heavy rows with long keys reach the byte limit before the record limit.
          const longPeak = yield* fill(store, RUN_DIAGNOSTICS_MAX_RECORDS, (index) =>
            skipped(START + 100_000 + index, `run:${index}:`.padEnd(500, "k")),
          );
          assert.isBelow(records(), RUN_DIAGNOSTICS_MAX_RECORDS);
          assert.isAtMost(longPeak, RUN_DIAGNOSTICS_MAX_BYTES);
        }),
      );
    }),
  );

  it.effect("leaves an unreadable file alone and lets callers carry on without it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { file, server } = yield* setup;
      yield* server((store) => store.flush);
      const damaged = Buffer.alloc(8_192, "not a database");
      yield* fs.writeFile(file, damaged);
      yield* server((store) =>
        Effect.gen(function* () {
          store.offer(link("event:1", START));
          yield* store.flush;
          assert.isUndefined(yield* store.recordedSince);
          assert.strictEqual((yield* store.links([EventId.make("event:1")])).size, 0);
          assert.deepStrictEqual(yield* store.uncommitted(newestSkipped), []);
        }),
      );
      assert.deepStrictEqual(Buffer.from(yield* fs.readFile(file)), damaged);
    }),
  );

  it.effect("counts what a lock or a full queue cost as a gap, keeping starts and finishes", () =>
    Effect.gen(function* () {
      const { file, server } = yield* setup;
      yield* server((store) =>
        Effect.gen(function* () {
          yield* store.flush;
          yield* TestClock.adjust("1 second");
          for (let index = 0; index < RunDiagnosticsStore.RUN_DIAGNOSTICS_MAX_QUEUED; index++) {
            store.offer(link(`event:routine:${index}`, START, true));
          }
          store.offer(link("event:finish", START + 1));
          yield* store.flush;
          const kept = yield* store.links([
            EventId.make("event:routine:0"),
            EventId.make("event:finish"),
          ]);
          assert.deepStrictEqual([...kept.keys()], ["event:finish"]);
          assert.strictEqual(yield* store.recordedSince, START + 1);
        }),
      );

      yield* TestClock.adjust("1 minute");
      yield* server((store) =>
        Effect.gen(function* () {
          yield* store.flush;
          assert.strictEqual(yield* store.recordedSince, START + 1);
          const other = new NodeSqlite.DatabaseSync(file);
          other.exec("BEGIN IMMEDIATE");
          let locked = true;
          // The first loss ends the lock, so a batch tried after it would be saved.
          const unlock = Logger.make(() => {
            if (locked) other.exec("ROLLBACK");
            locked = false;
          });
          const backlog = Array.from(
            { length: RunDiagnosticsStore.RUN_DIAGNOSTICS_MAX_QUEUED },
            (_, index) => link(`event:locked:${index}`, START + 2),
          );
          for (const entry of backlog) store.offer(entry);
          yield* Effect.gen(function* () {
            const reader = yield* Effect.forkChild(store.flush, { startImmediately: true });
            yield* Fiber.interrupt(reader);
            assert.isTrue(locked, "a reader can stop waiting for a write in progress");
            yield* store.flush;
          }).pipe(Effect.provide(Logger.layer([unlock])));
          assert.isFalse(locked);
          other.close();
          const saved = yield* store.links(backlog.map((entry) => entry.eventId));
          assert.strictEqual(saved.size, 0);
          assert.strictEqual(yield* store.recordedSince, START + 61_000);
          store.offer(link("event:after", START + 61_000));
          yield* store.flush;
          assert.strictEqual((yield* store.links([EventId.make("event:after")])).size, 1);
        }),
      );
    }),
  );
});
