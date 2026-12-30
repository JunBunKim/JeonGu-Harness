import { JEONGU_BRAND } from "@t3tools/shared/jeonguBrand";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as SqlClient from "effect/sql/SqlClient";

import {
  DISPATCH_POLICY_FILE,
  readDispatchPolicyLatch,
} from "../orchestration-v2/DispatchPolicy.ts";
import { checkDatabaseFile } from "../persistence/Migrations.ts";
import { baseDirFlag, resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";
import { inOwnerShell } from "./ownerShell.ts";

class DispatchPolicyResetError extends Schema.TaggedError<DispatchPolicyResetError>()(
  "DispatchPolicyResetError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override readonly [Runtime.errorReported] = false;
}

const failedOn = (path: string) => (cause: { readonly message: string }) =>
  new DispatchPolicyResetError({
    message: `Could not read or update ${path}, so nothing was reset. ${cause.message}`,
    cause,
  });

/** Runs in the caller's transaction. */
const deleteLatch = Effect.fn("cli.dispatchPolicy.deleteLatch")(function* () {
  if (!(yield* readDispatchPolicyLatch())) return false;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM jeongu_dispatch_policy_state WHERE id = 1`;
  return true;
});

const reset = Effect.fn("cli.dispatchPolicy.reset")(
  function* (flags: CliAuthLocationFlags) {
    if (!(yield* inOwnerShell)) {
      return yield* new DispatchPolicyResetError({
        message: `An agent's shell cannot reset the dispatch policy. Ask the owner to run \`${JEONGU_BRAND.cliName} dispatch-policy reset\` in their own terminal.`,
      });
    }
    const { stateDir, dbPath } = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
      quietLogs: true,
      prepareDirectories: false,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const policyPath = path.join(stateDir, DISPATCH_POLICY_FILE);
    const exists = (target: string) => fs.exists(target).pipe(Effect.mapError(failedOn(target)));
    const requireNoPolicyFile = Effect.gen(function* () {
      if (yield* exists(policyPath)) {
        return yield* new DispatchPolicyResetError({
          message: `The dispatch policy file still exists at ${policyPath}, so nothing was reset. Move it away first, then retry.`,
        });
      }
    });

    const clearLatch = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A running server writes from another process.
      yield* sql`PRAGMA busy_timeout = 5000`;
      // A file that appeared meanwhile rolls the delete back.
      return yield* sql.withTransaction(Effect.tap(deleteLatch(), requireNoPolicyFile));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* requireNoPolicyFile;
    // Opening a missing database would create an empty one.
    const cleared =
      (yield* exists(dbPath)) &&
      // Even an unused writer can checkpoint the WAL as it closes, so check read-only first.
      (yield* Effect.andThen(checkDatabaseFile(dbPath), clearLatch).pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(failedOn(dbPath)(cause)),
          MigrationError: (cause) => Effect.fail(failedOn(dbPath)(cause)),
          JeonGuMigrationError: (cause) => Effect.fail(failedOn(dbPath)(cause)),
        }),
      ));
    yield* Console.log(
      cleared
        ? `Cleared. JeonGu in ${stateDir} now runs without a dispatch policy until ${policyPath} exists again.`
        : `Nothing to reset: JeonGu in ${stateDir} has no record of a dispatch policy.`,
    );
  },
  Effect.tapErrorTag("DispatchPolicyResetError", (error) => Console.error(error.message)),
);

export const dispatchPolicyCommand = Command.make("dispatch-policy").pipe(
  Command.withDescription("Recover when the dispatch policy file is gone for good."),
  Command.withSubcommands([
    Command.make("reset", { baseDir: baseDirFlag }).pipe(
      Command.withDescription(
        "Let agents run without a dispatch policy after its file was removed on purpose. Refuses while the file exists, and in an agent's shell.",
      ),
      Command.withHandler(reset),
    ),
  ]),
);
