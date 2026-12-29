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
type Mirror =
  | { readonly status: "ok"; readonly documentsWorkFolder: string }
  | { readonly status: "unconfirmed" }
  | null;
type Life = {
  readonly managed?: ManagedPolicyDocument;
  readonly sql?: ReadonlyArray<string>;
  readonly act?: (save: Save, sql: SqlClient.SqlClient) => ReturnType<Save>;
  readonly expectEvent?: boolean;
  readonly onMirror?: (method: string) => Effect.Effect<void, PlatformError.PlatformError>;
};
const denied = PlatformError.systemError({
  _tag: "PermissionDenied",
  module: "FileSystem",
  method: "mirror",
});
const decodeFolder = Schema.decodeUnknownOption(DocumentsWorkFolder);
const unconfirmedMirror: Mirror = { status: "unconfirmed" };
const mirrorOk = (documentsWorkFolder: string): Mirror => ({ status: "ok", documentsWorkFolder });
const ok = (folder: string, row: string | null = folder, error?: string) => ({
  folder,
  status: "ok" as const,
  live: folder as string | null,
  mirror: mirrorOk(folder),
  row,
  ...(error ? { error } : {}),
});
const closed = (
  folder: string,
  row: string | null,
  mirror: Mirror = unconfirmedMirror,
  error?: string,
) => ({
  folder,
  status: "unconfirmed" as const,
  live: null as string | null,
  mirror,
  row,
  ...(error ? { error } : {}),
});
type Expected = ReturnType<typeof ok> | ReturnType<typeof closed>;

it.layer(NodeServices.layer)("SafetyFloorSettingsService", (it) => {
  const onDisk = Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-work-folder-" }));
  const database = Layer.fresh(SqlitePersistence.layerConfig);
  const storeRow = (f: string) => `REPLACE INTO jeongu_safety_floor_policy VALUES (1, '${f}', '')`;
  const start = (managed?: ManagedPolicyDocument) =>
    Layer.provide(Layer.fresh(layer), ManagedPolicy.layerTest(managed));

  const check = Effect.fnUntraced(function* (expected: Expected, life: Life = {}) {
    const fs = yield* FileSystem.FileSystem;
    const mirrorPath = `${(yield* ServerConfig.ServerConfig).stateDir}/jeongu-safety-floor.json`;
    const hook = (m: string, p: string) =>
      (p.endsWith("safety-floor.json") && life.onMirror?.(m)) || Effect.void;
    const actual = yield* Effect.gen(function* () {
      const service = yield* SafetyFloorSettingsService;
      const sql = yield* SqlClient.SqlClient;
      for (const statement of life.sql ?? []) yield* sql.unsafe(statement);
      const changes = yield* service.subscribeChanges;
      const run = life.act?.(service.setDocumentsWorkFolder, sql) ?? Effect.void;
      const error = yield* Effect.match(run, {
        onFailure: (e) => String(e.reason),
        onSuccess: () => undefined,
      });
      const after = yield* service.getState;
      if (life.expectEvent) {
        assert.deepEqual(
          yield* Stream.runHead(changes),
          Option.some({ documentsWorkFolder: expected.folder, status: expected.status }),
        );
      }
      const [row] = yield* sql`SELECT documents_work_folder AS f FROM jeongu_safety_floor_policy`;
      const raw = Option.getOrNull(yield* Effect.option(fs.readFileString(mirrorPath)));
      return {
        folder: after.documentsWorkFolder,
        status: after.status,
        live: service.getLivePolicy(),
        mirror: raw === null ? null : (JSON.parse(raw) as Mirror),
        row: (row?.f as string | undefined) ?? null,
        ...(error ? { error } : {}),
      } satisfies Expected;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(start(life.managed), database)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (p, enc) => Effect.andThen(hook("read", p), fs.readFileString(p, enc)),
        rename: (from, to) => Effect.andThen(hook("rename", to), fs.rename(from, to)),
        writeFileString: (to, s) => Effect.andThen(hook("write", to), fs.writeFileString(to, s)),
        remove: (p, opts) => Effect.andThen(hook("remove", p), fs.remove(p, opts)),
      }),
    );
    assert.deepEqual(actual, expected);
  });
  const save = (f: string, expected: Expected, life?: Life) =>
    check(expected, { ...life, act: (set) => set(f) });
  const emitSave = (f: string, expected: Expected, life?: Life) =>
    save(f, expected, { expectEvent: true, ...life });

  it.effect("keeps the folder across restarts under managed defaults and locks", () =>
    Effect.gen(function* () {
      const corp = (locked: boolean): ManagedPolicyDocument => ({
        schemaVersion: 1,
        organization: "Corp",
        limits: { documentsWorkFolder: { value: "Corp", locked } },
      });
      yield* check(ok("", null));
      yield* check(ok("Corp", null), { managed: corp(false) });
      yield* emitSave(" My Work \uD83D\uDCC1 ", ok("My Work \uD83D\uDCC1"), {
        managed: corp(false),
      });
      yield* check(ok("My Work \uD83D\uDCC1"));
      const locked = { managed: corp(true), sql: ["PRAGMA query_only = ON"] };
      yield* save("Corp", ok("Corp", "My Work \uD83D\uDCC1"), locked);
      yield* save("Other", ok("Corp", "My Work \uD83D\uDCC1", "managed-locked"), locked);
      yield* check(ok("My Work \uD83D\uDCC1"));
      yield* emitSave("", ok(""));
      yield* check(ok(""));
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("changes nothing when a save cannot commit", () =>
    Effect.gen(function* () {
      yield* emitSave("My Work", ok("My Work"));
      const refused = ok("My Work", "My Work", "not-saved");
      yield* save("a/b", refused);
      yield* save("Work\uD800", refused);
      yield* save("Next", refused, { sql: ["PRAGMA query_only = ON"] });
      yield* save("Next", refused, { sql: ["BEGIN"] });
      const [held, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      yield* check(ok("Next", "Next", "not-saved"), {
        expectEvent: true,
        onMirror: (m) =>
          m === "rename"
            ? Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release))
            : Effect.void,
        act: (set, sql) => {
          const blocked = Effect.andThen(Deferred.await(held), sql.withTransaction(set("Blocked")));
          return Effect.all(
            [set("Next"), Effect.ensuring(blocked, Deferred.succeed(release, undefined))],
            { concurrency: 2 },
          );
        },
      });
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("fails closed on an uncertain commit, a failed mirror or a bad row", () =>
    Effect.gen(function* () {
      yield* emitSave("My Work", ok("My Work"));
      const denyRead = (m: string) => (m === "read" ? Effect.fail(denied) : Effect.void);
      yield* check(closed("My Work", "My Work"), { onMirror: denyRead });
      yield* emitSave("Next", closed("Next", "Next", unconfirmedMirror, "saved-not-applied"), {
        onMirror: denyRead,
      });
      yield* emitSave("My Work", ok("My Work"));
      const sql = [
        "CREATE TEMP TABLE parent (id INTEGER PRIMARY KEY)",
        "CREATE TEMP TABLE child (id REFERENCES parent DEFERRABLE INITIALLY DEFERRED)",
        "CREATE TEMP TRIGGER fail AFTER UPDATE ON main.jeongu_safety_floor_policy BEGIN INSERT INTO child VALUES (1); END",
      ];
      yield* emitSave("Next", closed("Next", "My Work", unconfirmedMirror, "commit-uncertain"), {
        sql,
      });
      const methods = ["rename", "write", "remove"];
      for (const [last, mirror] of [unconfirmedMirror, null, mirrorOk("My Work")].entries()) {
        const onMirror = (m: string) =>
          methods.includes(m) && methods.indexOf(m) <= last ? Effect.fail(denied) : Effect.void;
        yield* emitSave("My Work", ok("My Work"));
        yield* emitSave("Next", closed("Next", "Next", mirror, "saved-not-applied"), { onMirror });
        yield* check(ok("Next"));
      }
      yield* check(ok("Next", "../x"), { sql: [storeRow("../x")] });
      yield* check(closed("", "../x"));
      yield* emitSave("Next", ok("Next"));
    }).pipe(Effect.provide(onDisk)),
  );

  it.effect("never loads a folder that is not committed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const load = Effect.provide(
        Effect.map(SafetyFloorSettingsService, (live) => live.getLivePolicy()),
        start(),
      );
      for (const run of [storeRow("My Work"), "BEGIN", storeRow("")]) yield* sql.unsafe(run);
      assert.isNull(yield* load);
      yield* sql.unsafe("ROLLBACK");
      assert.equal(yield* load, "My Work");
      assert.isNull(yield* sql.withTransaction(load));
    }).pipe(Effect.provide(Layer.provideMerge(SqlitePersistence.layerMemory, onDisk))),
  );

  it("reads folder names the same way in the schema and the safety floor", () => {
    const valid = {
      "": "",
      "  ": "",
      " My Work ": "My Work",
      ".work": ".work",
      "Work \uD83D\uDCC1": "Work \uD83D\uDCC1",
    };
    const invalid =
      "\t|\n|\r|Work\n|a/b|a\\b|C:|.|..|Work.|Work. |Work\uD800|Work\uDC00|\uDC00\uD800".split("|");
    for (const [raw, folder] of [...Object.entries(valid), ...invalid.map((raw) => [raw])]) {
      assert.equal(Option.getOrUndefined(decodeFolder(raw)), folder, raw);
      assert.equal(normalizeDocumentsWorkFolder(raw), folder ?? null, raw);
    }
  });
});
