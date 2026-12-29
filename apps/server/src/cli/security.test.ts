import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  Layer.fresh(TestConsole.layer),
);

it.effect.each([{ cloudEnabled: true }, { cloudEnabled: false }])(
  "qualifies the running build, holds a failure and honors --retest (cloud $cloudEnabled)",
  ({ cloudEnabled }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-security-cli-" });
      const entry = path.join(baseDir, "bin.mjs");
      yield* fs.writeFileString(entry, "");
      const receiptPath = path.join(baseDir, "userdata", "security-qualification.json");
      const readReceipt = fs
        .readFileString(receiptPath)
        .pipe(Effect.map((text) => JSON.parse(text) as Record<string, unknown>));
      const qualify = (...flags: ReadonlyArray<string>) =>
        runCliWith(["security", "qualify", "--base-dir", baseDir, ...flags], {
          cloudEnabled,
        }).pipe(
          // With no git on PATH the real fixture stops before it starts anything.
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.ExecutablePath, process.execPath),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Arguments, [process.execPath, entry, "security"]),
        );
      const failure = (...flags: ReadonlyArray<string>) =>
        Effect.flip(qualify(...flags)).pipe(Effect.map(String));

      assert.include(yield* failure(), "stopped at git lookup");
      const pending = yield* readReceipt;
      assert.strictEqual(pending.worktreeSkipVerified, false);
      assert.include(yield* failure(), "Use --retest");
      assert.include(yield* failure("--retest"), "stopped at git lookup");

      const verified = {
        ...pending,
        worktreeSkipVerified: true,
        serverVersion: "1.2.3",
        artifactPath: entry,
        artifactSha256: "hash",
        managedPolicyFingerprint: null,
        lastSeenActivePolicy: null,
        verifiedUtc: "2026-12-28T00:00:00.000Z",
      };
      yield* fs.writeFileString(receiptPath, JSON.stringify(verified));
      yield* qualify();
      assert.include((yield* TestConsole.logLines).join("\n"), "1.2.3 is already qualified");
    }).pipe(Effect.provide(CliTestLayer)),
);
