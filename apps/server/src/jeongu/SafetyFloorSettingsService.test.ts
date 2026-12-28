import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DocumentsWorkFolder, type ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { normalizeDocumentsWorkFolder } from "./claudeSafetyFloor.mjs";
import { layer, SafetyFloorSettingsService } from "./SafetyFloorSettingsService.ts";

type Save = (folder: string) => Effect.Effect<unknown, { readonly reason: unknown }>;
interface Life {
  readonly managed?: ManagedPolicyDocument;
  readonly sql?: ReadonlyArray<string>;
  readonly act?: (save: Save, sql: SqlClient.SqlClient) => ReturnType<Save>;
  /** Runs before the mirror file is renamed into place, written or removed. */
  readonly onMirror?: (method: string) => Effect.Effect<void, PlatformError.PlatformError>;
}
const reason = { _tag: "PermissionDenied", module: "FileSystem", method: "mirror" } as const;
const denied = PlatformError.systemError(reason);
const decodeFolder = Schema.decodeUnknownOption(DocumentsWorkFolder);

it.layer(NodeServices.layer)("SafetyFloorSettingsService", (it) => {
  const onDisk = Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-work-folder-" }));
  const database = Layer.fresh(SqlitePersistence.layerConfig);
  const unconfirmed = `{"status":"unconfirmed"}`;
  const mirrorOf = (folder: string) => `{"status":"ok","documentsWorkFolder":"${folder}"}`;
  const ok = (f: string, row: string | null = f) => [f, "ok", f, mirrorOf(f), row];
  const storeRow = (folder: string) =>
    `REPLACE INTO jeongu_safety_floor_policy VALUES (1, '${folder}', '')`;
  const start = (managed?: ManagedPolicyDocument) =>
    Layer.provide(Layer.fresh(layer), ManagedPolicy.layerTest(managed));
  /** One server lifetime, then [folder, status, live policy, mirror, SQLite row, refusal]. */
  const check = Effect.fnUntraced(function* (expected: ReadonlyArray<unknown>, life: Life = {}) {
    const fs = yield* FileSystem.FileSystem;
    const mirrorPath = `${(yield* ServerConfig.ServerConfig).stateDir}/jeongu-safety-floor.json`;
    const hook = (method: string, path: string) =>
      (path.endsWith("safety-floor.json") && life.onMirror?.(method)) || Effect.void;
    const actual = yield* Effect.gen(function* () {
      const service = yield* SafetyFloorSettingsService;
      const sql = yield* SqlClient.SqlClient;
      for (const statement of life.sql ?? []) yield* sql.unsafe(statement);
      const changes = yield* service.subscribeChanges;
      const before = yield* service.getState;
      const run = life.act?.(service.setDocumentsWorkFolder, sql) ?? Effect.void;
      const error = yield* Effect.match(run, { onFailure: (e) => [e.reason], onSuccess: () => [] });
      const after = yield* service.getState;
      if (after !== before) assert.deepEqual(yield* Stream.runHead(changes), Option.some(after));
      const [row] = yield* sql`SELECT documents_work_folder AS f FROM jeongu_safety_floor_policy`;
      const mirror = Option.getOrNull(yield* Effect.option(fs.readFileString(mirrorPath)));
      return [...Object.values(after), service.getLivePolicy(), mirror, row?.f ?? null, ...error];
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(start(life.managed), database)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) => Effect.andThen(hook("rename", to), fs.rename(from, to)),
        writeFileString: (to, s) => Effect.andThen(hook("write", to), fs.writeFileString(to, s)),
        remove: (path, options) => Effect.andThen(hook("remove", path), fs.remove(path, options)),
      }),
    );
    assert.deepEqual(actual, expected);
  });
  const save = (folder: string, expected: ReadonlyArray<unknown>, life?: Life) =>
    check(expected, { ...life, act: (set) => set(folder) });

  it.effect("keeps the folder across restarts under managed defaults and locks", () =>
    Effect.gen(function* () {
      const corp = (locked: boolean): ManagedPolicyDocument => ({
        schemaVersion: 1,
        organization: "Corp",
        limits: { documentsWorkFolder: { value: "Corp", locked } },
      });
      yield* check(ok("", null));
      yield* check(ok("Corp", null), { managed: corp(false) });
      yield* save(" My Work ", ok("My Work"), { managed: corp(false) });
      const locked = { managed: corp(true), sql: ["PRAGMA query_only = ON"] };
      yield* save("Corp", ok("Corp", "My Work"), locked);
      yield* save("Other", [...ok("Corp", "My Work"), "managed-locked"], locked);
      yield* check(ok("My Work"));
      yield* save("", ok(""));
      yield* check(ok(""));
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("changes nothing when a save cannot commit", () =>
    Effect.gen(function* () {
      yield* save("My Work", ok("My Work"));
      const refused = [...ok("My Work"), "not-saved"];
      yield* save("a/b", refused);
      yield* save("Next", refused, { sql: ["PRAGMA query_only = ON"] });
      yield* save("Next", refused, { sql: ["BEGIN"] });

      // The first save holds the lock until one in a transaction is refused, which also cancels it.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* check([...ok("Next"), "not-saved"], {
        onMirror: () => Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)),
        act: (set, sql) => {
          const blocked = Effect.andThen(Deferred.await(held), sql.withTransaction(set("Blocked")));
          const released = Effect.ensuring(blocked, Deferred.succeed(release, undefined));
          return Effect.all([set("Next"), released], { concurrency: 2 });
        },
      });
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("fails closed on an uncertain commit, a failed mirror or a bad row", () =>
    Effect.gen(function* () {
      const closed = ["Next", "unconfirmed", null];
      yield* save("My Work", ok("My Work"));
      // The deferred foreign key lets the write through and makes COMMIT itself fail.
      const sql = [
        "CREATE TEMP TABLE parent (id INTEGER PRIMARY KEY)",
        "CREATE TEMP TABLE child (id REFERENCES parent DEFERRABLE INITIALLY DEFERRED)",
        "CREATE TEMP TRIGGER fail AFTER UPDATE ON main.jeongu_safety_floor_policy BEGIN INSERT INTO child VALUES (1); END",
      ];
      yield* save("Next", [...closed, unconfirmed, "My Work", "commit-uncertain"], { sql });
      // Each round also denies the next fallback: rename, then overwriting, then removing.
      const methods = ["rename", "write", "remove"];
      for (const [last, mirror] of [unconfirmed, null, mirrorOf("My Work")].entries()) {
        const onMirror = (method: string) =>
          methods.indexOf(method) > last ? Effect.void : Effect.fail(denied);
        yield* save("My Work", ok("My Work"));
        yield* save("Next", [...closed, mirror, "Next", "saved-not-applied"], { onMirror });
        yield* check(ok("Next"));
      }
      yield* check(ok("Next", "../x"), { sql: [storeRow("../x")] });
      yield* check(["", "unconfirmed", null, unconfirmed, "../x"]);
      yield* save("Next", ok("Next"));
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("never loads a folder that is not committed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const policy = Effect.map(SafetyFloorSettingsService, (live) => live.getLivePolicy());
      const load = Effect.provide(policy, start());
      for (const run of [storeRow("My Work"), "BEGIN", storeRow("")]) yield* sql.unsafe(run);
      assert.isNull(yield* load);
      yield* sql.unsafe("ROLLBACK");
      assert.equal(yield* load, "My Work");
      assert.isNull(yield* sql.withTransaction(load));
    }).pipe(Effect.provide(Layer.provideMerge(SqlitePersistence.layerMemory, onDisk))),
  );

  it("reads folder names the same way in the schema and the safety floor", () => {
    const valid = { "": "", "  ": "", " My Work ": "My Work", ".work": ".work" };
    const invalid = "\t|\n|\r|Work\n|a/b|a\\b|C:|.|..|Work.|Work. ".split("|");
    for (const [raw, folder] of [...Object.entries(valid), ...invalid.map((raw) => [raw])]) {
      assert.equal(Option.getOrUndefined(decodeFolder(raw)), folder, raw);
      assert.equal(normalizeDocumentsWorkFolder(raw), folder ?? null, raw);
    }
  });
});
