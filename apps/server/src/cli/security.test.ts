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
import { hashQualificationArtifact } from "../security/qualify.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  Layer.fresh(TestConsole.layer),
);

it.effect.each([{ cloudEnabled: true }, { cloudEnabled: false }])(
  "qualifies only a self-contained build it has really tested (cloud $cloudEnabled)",
  ({ cloudEnabled }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-security-cli-" });
      const binary = path.join(baseDir, "t3");
      yield* fs.writeFileString(binary, "");
      const stateDir = path.join(baseDir, "userdata");
      const receiptPath = path.join(stateDir, "security-qualification.json");
      const readReceipt = fs
        .readFileString(receiptPath)
        .pipe(Effect.map((text) => JSON.parse(text) as Record<string, unknown>));
      const run = (isExecutable: boolean, ...flags: ReadonlyArray<string>) =>
        runCliWith(["security", "qualify", "--base-dir", baseDir, ...flags], {
          cloudEnabled,
        }).pipe(
          // With no git on PATH the real fixture stops before it starts anything.
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.ExecutablePath, binary),
          Effect.provideService(HostProcess.IsExecutable, isExecutable),
          Effect.provideService(HostProcess.Arguments, [
            binary,
            path.join(baseDir, "bin.ts"),
            "security",
          ]),
        );
      const qualify = (...flags: ReadonlyArray<string>) => run(true, ...flags);
      const failure = (...flags: ReadonlyArray<string>) =>
        Effect.flip(qualify(...flags)).pipe(Effect.map(String));

      assert.include(String(yield* Effect.flip(run(false))), "standalone t3 binary");
      assert.isFalse(yield* fs.exists(stateDir));

      assert.include(yield* failure(), "stopped at git lookup");
      const pending = yield* readReceipt;
      assert.strictEqual(pending.worktreeSkipVerified, false);
      assert.include(yield* failure(), "Use --retest");
      assert.include(yield* failure("--retest"), "stopped at git lookup");

      const verified = {
        ...pending,
        worktreeSkipVerified: true,
        serverVersion: "1.2.3",
        artifactPath: binary,
        artifactSha256: yield* hashQualificationArtifact(binary),
        managedPolicyFingerprint: null,
        lastSeenActivePolicy: null,
        verifiedUtc: "2026-12-28T00:00:00.000Z",
      };
      yield* fs.writeFileString(receiptPath, JSON.stringify(verified));
      yield* qualify();
      assert.include((yield* TestConsole.logLines).join("\n"), "1.2.3 is already qualified");

      yield* fs.writeFileString(
        receiptPath,
        JSON.stringify({ ...verified, artifactSha256: "hash" }),
      );
      assert.include(yield* failure(), "stopped at git lookup");
      assert.strictEqual((yield* readReceipt).worktreeSkipVerified, false);
    }).pipe(Effect.provide(CliTestLayer)),
);

it.effect.each([{ cloudEnabled: true }, { cloudEnabled: false }])(
  "fails preflight and open without touching the home they check (cloud $cloudEnabled)",
  ({ cloudEnabled }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-security-cli-" }),
      );
      const baseDir = path.join(root, "home");
      const repo = path.join(root, "repo");
      yield* fs.makeDirectory(path.join(repo, "nested", ".git"), { recursive: true });
      const failure = (...args: ReadonlyArray<string>) =>
        runCliWith(["security", ...args, "--base-dir", baseDir], { cloudEnabled }).pipe(
          Effect.flip,
          Effect.map(String),
        );

      assert.include(yield* failure("preflight", "--json"), "could not be read in full");
      const printed = (yield* TestConsole.logLines).join("\n");
      const result = JSON.parse(printed) as { readonly passed: boolean; readonly error: string };
      assert.isFalse(result.passed);
      assert.include(result.error, "could not be read in full");
      assert.include(yield* failure("open", repo, "--no-open"), "nested repository");
      assert.isFalse(yield* fs.exists(baseDir));
    }).pipe(Effect.provide(CliTestLayer)),
);
