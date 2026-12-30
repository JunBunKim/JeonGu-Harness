import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestConsole from "effect/testing/TestConsole";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import { makePolicyWriter } from "../../testkit/DispatchPolicyFixture.ts";
import { runCliWith } from "../binCli.ts";
import { DispatchPolicyReader, layerFromPath } from "../orchestration-v2/DispatchPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const AGENT_SHELL = { T3CODE_THREAD_ID: "t1", TERM_PROGRAM: "vscode" };
const APP_TERMINAL = { T3CODE_THREAD_ID: "t1", TERM_PROGRAM: "t3code" };

const layerCli = Layer.mergeAll(NodeCrypto.layer, NetService.layer, FetchHttpClient.layer);
const testLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

const reset = (baseDir: string, env: Record<string, string>) =>
  runCliWith(["dispatch-policy", "reset", "--base-dir", baseDir], { version: "0.0.0" }).pipe(
    Effect.provide(layerCli),
    Effect.provideService(HostProcess.Environment, env),
  );
const refusal = (baseDir: string, env: Record<string, string>) =>
  Effect.map(Effect.flip(reset(baseDir, env)), String);

/** What each reset reported, without the server's own log lines. */
const outcomes = Effect.map(TestConsole.logLines, (lines) =>
  lines.flatMap((line) => String(line).match(/^(?:Cleared|Nothing to reset)/)?.[0] ?? []),
);

const setup = Effect.fn(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-policy-reset-" });
  const stateDir = `${baseDir}/userdata`;
  const policyPath = `${stateDir}/orchestration-policy.json`;
  const dbPath = `${stateDir}/statev2.sqlite`;
  yield* fileSystem.makeDirectory(stateDir);
  /** Runs `use` beside a live server's policy reader and database connection. */
  const withServer = <E, R>(
    use: (kind: Effect.Effect<string>, sql: SqlClient.SqlClient) => Effect.Effect<void, E, R>,
  ) =>
    Effect.gen(function* () {
      const reader = yield* DispatchPolicyReader;
      const kind = Effect.map(reader.read, (state) => state.kind);
      yield* use(kind, yield* SqlClient.SqlClient);
    }).pipe(
      Effect.provide(
        layerFromPath(policyPath).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath))),
      ),
    );
  return { fileSystem, baseDir, stateDir, policyPath, dbPath, withServer };
});

describe("t3 dispatch-policy reset", () => {
  it.effect("lets only an owner shell unlatch a running server whose policy file is gone", () =>
    Effect.gen(function* () {
      const { fileSystem, baseDir, policyPath, withServer } = yield* setup();
      const writePolicy = makePolicyWriter(policyPath);
      yield* withServer(
        Effect.fnUntraced(function* (kind) {
          for (const env of [{}, APP_TERMINAL]) {
            yield* writePolicy();
            assert.strictEqual(yield* kind, "Loaded");
            assert.include(yield* refusal(baseDir, env), "orchestration-policy.json");
            yield* fileSystem.remove(policyPath);
            // The refused reset left the latch.
            assert.strictEqual(yield* kind, "MissingAfterConfigured");
            assert.include(
              yield* refusal(baseDir, AGENT_SHELL),
              "Ask the owner to run `jeongu dispatch-policy reset`",
            );
            assert.strictEqual(yield* kind, "MissingAfterConfigured");
            yield* reset(baseDir, env);
            assert.strictEqual(yield* kind, "Unconfigured");
          }
          yield* reset(baseDir, {});
        }),
      );
      assert.deepStrictEqual(yield* outcomes, ["Cleared", "Cleared", "Nothing to reset"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the latch when the policy file cannot be checked or appears mid-reset", () =>
    Effect.gen(function* () {
      const { fileSystem, baseDir, policyPath, withServer } = yield* setup();
      yield* makePolicyWriter(policyPath)();
      yield* withServer(
        Effect.fnUntraced(function* (kind) {
          yield* fileSystem.remove(policyPath);
          const isPolicy = (path: string) => path.endsWith("orchestration-policy.json");
          const denied = PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "access",
          });
          let checks = 0;
          for (const exists of [
            () => Effect.fail(denied),
            // Absent at first, then there once the reset holds the database.
            () => Effect.sync(() => ++checks > 1),
          ]) {
            yield* refusal(baseDir, {}).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                exists: (path) => (isPolicy(path) ? exists() : fileSystem.exists(path)),
              }),
            );
            assert.strictEqual(yield* kind, "MissingAfterConfigured");
          }
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "refuses a database that this build does not support or that lost its latch table",
    () =>
      Effect.gen(function* () {
        const { fileSystem, baseDir, policyPath, withServer } = yield* setup();
        yield* makePolicyWriter(policyPath)();
        yield* withServer(
          Effect.fnUntraced(function* (kind, sql) {
            yield* fileSystem.remove(policyPath);
            yield* sql`INSERT INTO jeongu_migrations (id, name, applied_at) VALUES (14, 'Future', '')`;
            assert.include(yield* refusal(baseDir, {}), "14_Future");
            assert.strictEqual(yield* kind, "MissingAfterConfigured");
            assert.lengthOf(yield* sql`SELECT 1 FROM jeongu_migrations WHERE id >= 14`, 1);
            yield* sql`DELETE FROM jeongu_migrations WHERE id = 14`;
            yield* reset(baseDir, {});
            assert.strictEqual(yield* kind, "Unconfigured");
            yield* sql`DROP TABLE jeongu_dispatch_policy_state`;
            assert.include(yield* refusal(baseDir, {}), "statev2.sqlite");
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("changes nothing where no server, or only an older one, has run", () =>
    Effect.gen(function* () {
      const { fileSystem, baseDir, stateDir, withServer } = yield* setup();
      yield* reset(baseDir, {});
      assert.deepStrictEqual(yield* fileSystem.readDirectory(stateDir), []);
      yield* withServer(
        Effect.fnUntraced(function* (_kind, sql) {
          yield* sql`DROP TABLE jeongu_dispatch_policy_state`;
          yield* sql`DELETE FROM jeongu_migrations WHERE id = 13`;
          yield* reset(baseDir, {});
        }),
      );
      assert.deepStrictEqual(yield* outcomes, ["Nothing to reset", "Nothing to reset"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
