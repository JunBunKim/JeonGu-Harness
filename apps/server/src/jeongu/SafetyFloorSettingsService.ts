import { DocumentsWorkFolder } from "@t3tools/contracts/managedPolicy";
import type { SafetyFloorDocumentsState as State } from "@t3tools/contracts/server";
import { SafetyFloorSettingsError } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { normalizeDocumentsWorkFolder } from "./claudeSafetyFloor.mjs";

const Mirror = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok"), documentsWorkFolder: DocumentsWorkFolder }),
  Schema.Struct({ status: Schema.Literal("unconfirmed") }),
]);
const encodeMirror = Schema.encodeSync(Schema.fromJsonString(Mirror));
const decodeFolder = Schema.decodeEffect(DocumentsWorkFolder);

/** SQLite holds the user's Documents folder; a mirror file tells other processes what applies. */
export class SafetyFloorSettingsService extends Context.Service<
  SafetyFloorSettingsService,
  {
    readonly getState: Effect.Effect<State>;
    /** The folder in force, "" when off, or null when unconfirmed, which guards must refuse on. */
    readonly getLivePolicy: () => string | null;
    readonly setDocumentsWorkFolder: (
      raw: string,
    ) => Effect.Effect<State, SafetyFloorSettingsError>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<State>, never, Scope.Scope>;
  }
>()("t3/jeongu/SafetyFloorSettingsService") {}

const make = Effect.gen(function* () {
  const { dbPath, stateDir } = yield* ServerConfig.ServerConfig;
  const { document } = yield* ManagedPolicy.ManagedPolicy;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const managed = document?.limits?.documentsWorkFolder;
  const mirrorPath = path.join(stateDir, "jeongu-safety-floor.json");
  const lock = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.unbounded<State>();
  const insideTransaction = Effect.map(Effect.serviceOption(sql.transactionService), Option.isSome);
  let state: State = { documentsWorkFolder: managed?.value ?? "", status: "unconfirmed" };

  const failClosed = Effect.fnUntraced(function* (documentsWorkFolder: string) {
    state = { documentsWorkFolder, status: "unconfirmed" };
    yield* fs.writeFileString(mirrorPath, encodeMirror({ status: "unconfirmed" })).pipe(
      Effect.catch(() => fs.remove(mirrorPath)),
      Effect.ignore({ log: true }),
    );
    yield* PubSub.publish(changesPubSub, state);
  });

  const apply = Effect.fnUntraced(
    function* (documentsWorkFolder: string) {
      const contents = encodeMirror({ status: "ok", documentsWorkFolder });
      const found = yield* fs.readFileString(mirrorPath).pipe(
        Effect.catchIf(
          (e) => e.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (found !== contents) {
        yield* writeFileStringAtomically({ filePath: mirrorPath, contents });
        if ((yield* fs.readFileString(mirrorPath)) !== contents) {
          return yield* Effect.fail("Safety floor mirror contents changed after write.");
        }
      }
      state = { documentsWorkFolder, status: "ok" };
      yield* PubSub.publish(changesPubSub, state);
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  let startupTarget = state.documentsWorkFolder;
  yield* Effect.gen(function* () {
    // A transaction around startup could show a folder that is never committed.
    if (yield* insideTransaction) return yield* failClosed(startupTarget);
    const [row] = yield* sql<{ readonly folder: unknown }>`
      SELECT documents_work_folder AS folder FROM jeongu_safety_floor_policy WHERE id = 1
    `.pipe(
      sql.withTransaction,
      Effect.provideService(SqlClient.BeginTransaction, "BEGIN"),
      NodeSqliteClient.readOnly,
    );
    const stored = normalizeDocumentsWorkFolder(row ? row.folder : (managed?.value ?? ""));
    if (stored === null) return yield* failClosed(startupTarget);
    startupTarget = managed?.locked ? managed.value : stored;
    yield* apply(startupTarget);
  }).pipe(
    Effect.tapCause((cause) => Effect.logWarning("Failed to load the Documents folder.", cause)),
    Effect.catchCause(() => failClosed(startupTarget)),
  );

  type Reason = SafetyFloorSettingsError["reason"];
  const refuse = (reason: Reason, settingsPath?: string, cause?: unknown) =>
    new SafetyFloorSettingsError({ reason, settingsPath, cause });
  const setDocumentsWorkFolder = Effect.fn("SafetyFloorSettingsService.setDocumentsWorkFolder")(
    function* (raw: string) {
      const folder = yield* Effect.mapError(decodeFolder(raw), (cause) =>
        refuse("not-saved", undefined, cause),
      );
      if (managed?.locked) {
        if (folder === managed.value) return state;
        const managedBy = document?.organization;
        return yield* new SafetyFloorSettingsError({ reason: "managed-locked", managedBy });
      }
      let insertCompleted = false;
      yield* sql`
        INSERT INTO jeongu_safety_floor_policy (id, documents_work_folder, updated_at)
        VALUES (1, ${folder}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT (id) DO UPDATE
        SET documents_work_folder = excluded.documents_work_folder, updated_at = excluded.updated_at
      `.pipe(
        Effect.tap(() => Effect.sync(() => (insertCompleted = true))),
        sql.withTransaction,
        Effect.catchCause((cause) => {
          if (!insertCompleted) return refuse("not-saved", dbPath, Cause.squash(cause));
          // Only COMMIT was left to fail, and a lost writer can hide whether it took effect.
          const uncertain = refuse("commit-uncertain", dbPath, Cause.squash(cause));
          return Effect.andThen(failClosed(folder), uncertain);
        }),
      );
      yield* apply(folder).pipe(
        Effect.catchCause((cause) =>
          Effect.andThen(
            failClosed(folder),
            refuse("saved-not-applied", mirrorPath, Cause.squash(cause)),
          ),
        ),
      );
      return state;
    },
    // A cancelled caller must not leave a committed folder unapplied.
    Effect.uninterruptible,
    lock.withPermit,
    // Checked before the lock: a caller holding the writer would deadlock with a save waiting for it.
    (save) =>
      Effect.flatMap(insideTransaction, (inside) => (inside ? refuse("not-saved", dbPath) : save)),
  );

  return SafetyFloorSettingsService.of({
    getState: Effect.sync(() => state),
    getLivePolicy: () => (state.status === "ok" ? state.documentsWorkFolder : null),
    setDocumentsWorkFolder,
    subscribeChanges: Effect.map(PubSub.subscribe(changesPubSub), Stream.fromSubscription),
  });
});

export const layer = Layer.effect(SafetyFloorSettingsService, make);
