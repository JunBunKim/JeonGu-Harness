import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { requireQualifiedArtifact } from "./preflight.ts";
import {
  hashQualificationArtifact,
  parseGitTrace2Commands,
  qualifyBuild,
  QUALIFICATION_FIXTURE_DIGEST,
  readArtifactStamp,
  resolveCurrentQualificationTarget,
  resolveProcessQualificationTarget,
  runWorktreeQualificationFixture,
  verifyQualificationReceipt,
  type QualificationFixtureResult,
  type QualificationTarget,
} from "./qualify.ts";

const layer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, NetService.layer);

const passing = (artifactSha256: string): QualificationFixtureResult => ({
  passed: true,
  fixtureDigest: QUALIFICATION_FIXTURE_DIGEST,
  checks: [{ name: "skip", ok: true }],
  runtime: { serverVersion: "1.2.3", managedPolicyFingerprint: "policy", artifactSha256 },
});

const setup = Effect.fn("qualify.test.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qualify-test-" });
  const artifactPath = path.join(stateDir, "t3");
  yield* fs.writeFileString(artifactPath, "tested build");
  const sha256 = yield* hashQualificationArtifact(artifactPath);
  const receiptPath = path.join(stateDir, "security-qualification.json");
  let fixtureRuns = 0;
  return {
    artifactPath,
    sha256,
    tamper: fs.writeFileString(artifactPath, "other build!"),
    readReceipt: fs
      .readFileString(receiptPath)
      .pipe(Effect.map((text) => JSON.parse(text) as { readonly worktreeSkipVerified: boolean })),
    files: fs.readDirectory(stateDir),
    fixtureRuns: () => fixtureRuns,
    qualify: (
      options: {
        readonly retest?: boolean;
        readonly activeManagedPolicyFingerprint?: string | null;
        readonly target?: QualificationTarget;
        readonly fixture?: Effect.Effect<QualificationFixtureResult>;
      } = {},
    ) =>
      qualifyBuild({
        target: { kind: "standalone-binary", executablePath: artifactPath },
        ...options,
        stateDir,
        runFixture: () =>
          Effect.suspend(() => {
            fixtureRuns += 1;
            return options.fixture ?? Effect.succeed(passing(sha256));
          }),
      }),
  };
});

it.layer(layer)("qualifyBuild", (it) => {
  it.effect("drops the old receipt before testing and holds a failed build until a retest", () =>
    Effect.gen(function* () {
      const build = yield* setup();
      yield* build.qualify();
      const failing = build.readReceipt.pipe(
        Effect.orDie,
        Effect.tap((receipt) =>
          Effect.sync(() => assert.strictEqual(receipt.worktreeSkipVerified, false)),
        ),
        Effect.as({ ...passing(build.sha256), passed: false }),
      );

      const failure = yield* Effect.flip(build.qualify({ retest: true, fixture: failing }));
      assert.strictEqual(failure._tag, "QualificationFixtureError");
      const held = yield* Effect.flip(build.qualify());
      assert.strictEqual(held._tag, "QualificationCooldownError");
      assert.strictEqual(build.fixtureRuns(), 2);

      assert.strictEqual((yield* build.qualify({ retest: true })).status, "qualified");
      yield* Effect.flip(build.qualify({ retest: true, fixture: failing }));
      yield* TestClock.adjust("6 hours");
      assert.strictEqual((yield* build.qualify()).status, "qualified");
    }),
  );

  it.effect.each([
    { evidence: "an archive replaced mid-run", tamper: true, change: {} },
    { evidence: "no checks", tamper: false, change: { checks: [] } },
    {
      evidence: "a failed check",
      tamper: false,
      change: { checks: [{ name: "skip", ok: false }] },
    },
    { evidence: "another fixture", tamper: false, change: { fixtureDigest: "older" } },
    {
      evidence: "a server run from another archive",
      tamper: false,
      change: { runtime: { ...passing("other").runtime } },
    },
  ])("leaves the build unverified on $evidence", ({ tamper, change }) =>
    Effect.gen(function* () {
      const build = yield* setup();
      const fixture = (tamper ? Effect.orDie(build.tamper) : Effect.void).pipe(
        Effect.as({ ...passing(build.sha256), ...change }),
      );
      yield* Effect.flip(build.qualify({ fixture }));
      assert.strictEqual((yield* build.readReceipt).worktreeSkipVerified, false);
    }),
  );

  it.effect("refuses a second run while one is testing, then releases the lock", () =>
    Effect.gen(function* () {
      const build = yield* setup();
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const first = yield* build
        .qualify({
          fixture: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(passing(build.sha256)),
          ),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const pending = yield* build.readReceipt;

      const second = yield* Effect.flip(build.qualify({ retest: true }));
      assert.strictEqual(second._tag, "QualificationLockedError");
      assert.deepStrictEqual(yield* build.readReceipt, pending);

      yield* Deferred.succeed(finish, undefined);
      assert.strictEqual((yield* Fiber.join(first)).status, "qualified");
      assert.sameMembers(yield* build.files, ["t3", "security-qualification.json"]);
    }),
  );

  it.effect("skips a qualified build until a retest, a policy change or a new archive", () =>
    Effect.gen(function* () {
      const build = yield* setup();
      const active = { activeManagedPolicyFingerprint: "policy" };
      const { receipt } = yield* build.qualify(active);
      assert.deepStrictEqual(yield* build.qualify(active), {
        status: "already-qualified",
        receipt,
      });
      // No running server means there is no active policy to compare.
      assert.strictEqual((yield* build.qualify()).status, "already-qualified");
      assert.strictEqual(build.fixtureRuns(), 1);

      yield* build.qualify({ activeManagedPolicyFingerprint: null });
      assert.strictEqual(build.fixtureRuns(), 2);
      yield* build.qualify({ activeManagedPolicyFingerprint: null, retest: true });
      assert.strictEqual(build.fixtureRuns(), 3);
      yield* build.tamper;
      yield* Effect.flip(build.qualify({ activeManagedPolicyFingerprint: null }));
      assert.strictEqual(build.fixtureRuns(), 4);
    }),
  );

  it.effect.each([
    { platform: "win32", resources: "resources", archive: "server.asar", foreign: "app.asar" },
    { platform: "darwin", resources: "../Resources", archive: "app.asar", foreign: "server.asar" },
    { platform: "linux", resources: "resources", archive: "app.asar", foreign: "server.asar" },
  ] as const)(
    "qualifies the $platform desktop build only by its own $archive",
    ({ platform, resources, archive, foreign }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const build = yield* setup();
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qualify-install-" });
        const install = Effect.fnUntraced(function* (name: string) {
          const executablePath = path.join(root, name, "app", "JeonGu");
          const resourcesPath = path.join(root, name, "app", resources);
          yield* fs.makeDirectory(path.dirname(executablePath), { recursive: true });
          yield* fs.makeDirectory(resourcesPath, { recursive: true });
          yield* fs.writeFileString(executablePath, "");
          for (const file of [archive, foreign]) {
            yield* fs.writeFileString(path.join(resourcesPath, file), "tested build");
          }
          return { executablePath, asarPath: path.join(resourcesPath, archive) };
        });
        const installed = yield* install("installed");
        const other = yield* install("other");
        const foreignPath = path.join(path.dirname(installed.asarPath), foreign);
        const current = (asarPath: string) =>
          resolveCurrentQualificationTarget().pipe(
            Effect.provideService(HostProcess.IsExecutable, false),
            Effect.provideService(HostProcess.ExecutablePath, installed.executablePath),
            Effect.provideService(HostProcess.Arguments, [
              installed.executablePath,
              path.join(asarPath, "apps", "server", "dist", "bin.mjs"),
            ]),
          );

        const target = yield* current(installed.asarPath);
        assert.deepStrictEqual(target, { kind: "packaged-asar", ...installed });
        const unsupported = yield* Effect.flip(current(foreignPath));
        assert.strictEqual(unsupported._tag, "QualificationUnsupportedBuildError");
        for (const asarPath of [foreignPath, other.asarPath]) {
          const refused = yield* Effect.flip(
            build.qualify({ target: { kind: "packaged-asar", ...installed, asarPath } }),
          );
          assert.strictEqual(refused._tag, "QualificationTargetError");
        }
        assert.strictEqual(build.fixtureRuns(), 0);
        assert.deepStrictEqual(yield* build.files, ["t3"]);

        const { receipt } = yield* build.qualify({ target });
        assert.strictEqual(receipt.artifactPath, installed.asarPath);
      }).pipe(Effect.provideService(HostProcess.Platform, platform)),
  );

  it.effect("knows an AppImage by its file, since each launch mounts it somewhere new", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const build = yield* setup();
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-mounts-" }));
      const [appImage, otherImage] = [path.join(root, "a.AppImage"), path.join(root, "b.AppImage")];
      yield* Effect.forEach([appImage, otherImage], (file) => fs.writeFileString(file, ""));
      const mount = Effect.fnUntraced(function* (name: string) {
        const executablePath = path.join(root, name, "jeongu");
        const asarPath = path.join(root, name, "resources", "app.asar");
        yield* fs.makeDirectory(path.dirname(asarPath), { recursive: true });
        yield* fs.writeFileString(executablePath, "");
        yield* fs.writeFileString(asarPath, "tested build");
        return { executablePath, asarPath, entry: path.join(asarPath, "apps/server/dist/bin.mjs") };
      });
      const [first, second] = [yield* mount(".mount_a"), yield* mount(".mount_b")];
      const qualify = (at: typeof first, appImagePath: string) =>
        resolveCurrentQualificationTarget().pipe(
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.ExecutablePath, at.executablePath),
          Effect.provideService(HostProcess.Arguments, [at.executablePath, at.entry]),
          Effect.provideService(HostProcess.Environment, { APPIMAGE: appImagePath }),
          Effect.flatMap((target) => build.qualify({ target })),
        );
      const { receipt } = yield* qualify(first, appImage);
      assert.strictEqual(receipt.appImagePath, appImage);
      assert.strictEqual((yield* qualify(second, appImage)).status, "already-qualified");

      const running = (appImagePath: string | undefined) =>
        Effect.gen(function* () {
          const { executablePath, entry } = second;
          const image = { executablePath, args: [entry, "serve"], appImagePath };
          const { artifactPath, ...found } = yield* resolveProcessQualificationTarget(image);
          yield* requireQualifiedArtifact({ artifactPath, ...found }, receipt);
          assert.strictEqual(artifactPath, second.asarPath);
          const { serverVersion, managedPolicyFingerprint } = receipt;
          const runtime = { serverVersion, managedPolicyFingerprint };
          yield* verifyQualificationReceipt({ receipt, artifactPath, runtime });
        });
      yield* running(appImage);
      for (const unknown of [otherImage, undefined, path.join(root, "gone.AppImage")]) {
        assert.include((yield* Effect.flip(running(unknown))).message, "The qualified build is");
      }
      yield* fs.writeFileString(second.asarPath, "tamper build");
      assert.include((yield* Effect.flip(running(appImage))).message, "qualification: artifact.");
      yield* Effect.flip(qualify(second, appImage));
      assert.strictEqual(build.fixtureRuns(), 2);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("names a standalone binary and refuses a build spread over several files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const current = (isExecutable: boolean, executablePath: string, ...entry: Array<string>) =>
        resolveCurrentQualificationTarget().pipe(
          Effect.provideService(HostProcess.IsExecutable, isExecutable),
          Effect.provideService(HostProcess.ExecutablePath, executablePath),
          Effect.provideService(HostProcess.Arguments, [executablePath, ...entry]),
        );
      // A standalone binary repeats itself at argv[1].
      const standalone = path.resolve("runtime", "t3");
      assert.deepStrictEqual(yield* current(true, standalone, standalone), {
        kind: "standalone-binary",
        executablePath: standalone,
      });
      const refusals = yield* Effect.forEach(
        [
          [],
          ["src/bin.ts"],
          ["resources/server.asar.unpacked/apps/server/dist/bin.mjs"],
          ["resources/server.asar/apps/server/dist/other.mjs"],
        ],
        (entry) => Effect.flip(current(false, "node", ...entry)),
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      for (const refusal of refusals) {
        assert.strictEqual(refusal._tag, "QualificationUnsupportedBuildError");
      }
    }),
  );

  it.effect("records a standalone binary as its own artifact", () =>
    Effect.gen(function* () {
      const build = yield* setup();
      const { receipt } = yield* build.qualify();
      assert.strictEqual(receipt.artifactPath, build.artifactPath);
      assert.strictEqual(receipt.artifactSha256, build.sha256);
    }),
  );

  it.effect("verifies only the running build its receipt describes", () =>
    Effect.gen(function* () {
      const build = yield* setup();
      const { receipt } = yield* build.qualify();
      const [, mtimeMs, ctimeMs] = yield* readArtifactStamp(build.artifactPath);
      const running = {
        receipt,
        artifactPath: build.artifactPath,
        runtime: { serverVersion: "1.2.3", managedPolicyFingerprint: "policy" },
        processCreateTimeMs: Math.max(mtimeMs, ctimeMs),
      };
      const mismatch = (change: Partial<Parameters<typeof verifyQualificationReceipt>[0]>) =>
        Effect.flip(verifyQualificationReceipt({ ...running, ...change })).pipe(
          Effect.map((error) => ("mismatch" in error ? error.mismatch : error._tag)),
        );

      assert.deepStrictEqual(yield* verifyQualificationReceipt(running), receipt);
      const { artifactStamp, fixtureDigest, lastAttemptMs } = receipt;
      const pending = { artifactStamp, fixtureDigest, lastAttemptMs };
      assert.deepStrictEqual(
        yield* Effect.all([
          mismatch({ receipt: { ...pending, worktreeSkipVerified: false } }),
          mismatch({ expectedFixtureDigest: "newer" }),
          mismatch({ runtime: { ...running.runtime, serverVersion: "1.2.4" } }),
          mismatch({ runtime: { ...running.runtime, managedPolicyFingerprint: null } }),
          mismatch({ processCreateTimeMs: running.processCreateTimeMs - 1 }),
          build.tamper.pipe(Effect.andThen(mismatch({ processCreateTimeMs: undefined }))),
        ]),
        [
          "unverified receipt",
          "fixture",
          "server version",
          "managed policy",
          "artifact newer than the running server",
          "artifact",
        ],
      );
    }),
  );
});

it.effect("reads only the git commands started after the byte offset", () =>
  Effect.gen(function* () {
    const line = (event: string, ...argv: ReadonlyArray<string>) =>
      `{"event":"${event}","argv":["git",${argv.map((arg) => `"${arg}"`).join(",")}]}\n`;
    const encoder = new TextEncoder();
    // The accent makes the byte offset differ from the character offset.
    const before = line("start", "submodule", "update", "é");
    const skipped =
      line("start", "-c", "a=b", "worktree", "add") + line("exit", "submodule", "update");
    const updated = line("start", "submodule", "update", "--init");
    const fromByte = encoder.encode(before).length;
    const parse = (text: string) => parseGitTrace2Commands(encoder.encode(before + text), fromByte);

    assert.deepStrictEqual(yield* parse(skipped), { worktreeAdded: true, submoduleUpdates: [] });
    assert.deepStrictEqual(yield* parse(updated), {
      worktreeAdded: false,
      submoduleUpdates: [["git", "submodule", "update", "--init"]],
    });
    yield* Effect.flip(parse('{"event":"start","argv":["git","subm'));
    for (const argv of ["", ',"argv":[]', ',"argv":[""]', ',"argv":["git",7]']) {
      yield* Effect.flip(parse(`${skipped}{"event":"start"${argv}}\n`));
    }
  }),
);

it.live("starts a standalone binary with its command first", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qualify-standalone-" });
    // Node stands in for the binary: given `serve` first, it runs this file and records the rest.
    yield* fs.writeFileString(
      path.join(workDir, "serve"),
      'require("node:fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));',
    );
    yield* Effect.flip(
      runWorktreeQualificationFixture(
        { kind: "standalone-binary", executablePath: process.execPath },
        { workDir },
      ),
    );
    const args = yield* fs
      .readFileString(path.join(workDir, "args.json"))
      .pipe(Effect.map((text) => JSON.parse(text) as ReadonlyArray<string>));
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
    assert.strictEqual(valueOf("--host"), "127.0.0.1");
    assert.isAbove(Number(valueOf("--port")), 0);
    assert.notInclude(args, process.execPath);
  }).pipe(Effect.provide(layer)),
);
