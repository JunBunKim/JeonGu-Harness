// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputs,
  compactStepOutput,
  comparisonBase,
  runSteps,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

describe("check:changed", () => {
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// A slice one commit off local main, which is one commit ahead of every remote main.
const sliceFixture = Effect.fn("sliceFixture")(function* (remotes: ReadonlyArray<string>) {
  const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  const commit = (message: string) => {
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  const remoteMain = commit("remote main");
  for (const remote of remotes) {
    git("remote", "add", remote, "https://example.invalid/" + remote);
    git("update-ref", "refs/remotes/" + remote + "/main", remoteMain);
  }
  const localMain = commit("local main");
  git("checkout", "-q", "-b", "slice");
  commit("slice");
  return { root, remoteMain, localMain };
});

describe("comparisonBase", () => {
  it.effect("compares a fork without origin against its local main", () =>
    Effect.gen(function* () {
      const { root, localMain } = yield* sliceFixture(["upstream"]);
      assert.deepStrictEqual(yield* comparisonBase(root, Option.none()), {
        ref: "main",
        base: localMain,
        ahead: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores a local main that is ahead when origin exists", () =>
    Effect.gen(function* () {
      const { root, remoteMain } = yield* sliceFixture(["origin", "upstream"]);
      assert.deepStrictEqual(yield* comparisonBase(root, Option.none()), {
        ref: "origin/main",
        base: remoteMain,
        ahead: 2,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses an explicit ref over both defaults", () =>
    Effect.gen(function* () {
      const fork = yield* sliceFixture(["upstream"]);
      assert.deepStrictEqual(yield* comparisonBase(fork.root, Option.some("upstream/main")), {
        ref: "upstream/main",
        base: fork.remoteMain,
        ahead: 2,
      });
      const clone = yield* sliceFixture(["origin"]);
      assert.deepStrictEqual(yield* comparisonBase(clone.root, Option.some("main")), {
        ref: "main",
        base: clone.localMain,
        ahead: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/known-failures.ts",
    "scripts/lib/windows-workload.ts",
    "scripts/lib/workload-memory.ts",
    "scripts/readiness.ts",
    "scripts/shared-store.ts",
    ".github/scripts/ci-changes.cjs",
    "oxlint-plugin-t3code/allowlistMonotonic.ts",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  write("packages/marketing/package.json", JSON.stringify({ name: "@t3tools/marketing" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { spawnSync } from 'node:child_process';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    if (process.env.COMPILER_TOTALS && args.includes('-t')) console.log(process.env.COMPILER_TOTALS);
    if (process.env.REAL_VITEST && args[0] === 'test') {
      const bin = path.join(process.env.REAL_VITEST, 'bin/vp');
      process.exit(spawnSync(process.execPath, [bin, ...args], { stdio: 'inherit' }).status ?? 1);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "yield* HostProcess.Platform",
      '"win32"',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run("", ["--compact"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).toContain("cache: updated");
  expect(run()).toContain("cache: hit");
  project.write(project.source, "a\0c");
  expect(run()).toContain("cache: updated");
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "node",
      "node_modules/@effect/tsgo/dist/effect-tsgo.cjs",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      project.source,
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step, [], { CI: "1" });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it.effect(
  "monitors primary checkouts on Windows: unmeasured checks pass while install stays on hold",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      using project = launcherFixture();
      project.write(
        "packages/example/package.json",
        JSON.stringify({ name: "example", version: "1.0.1" }),
      );
      const result = project.run("", [], { CI: "" });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain("Installation is on hold");
      expect(project.calls().some(({ args }) => args[0] === "install")).toBe(false);
    }),
);

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed inputs", () => {
  const base: InputCategoryDigests = {
    tracked: { "a.ts": "1", "b.ts": "1" },
    untracked: {},
    generated: {},
    declarations: { "c.d.ts": "1" },
    env: {},
    install: {},
  };
  expect(
    changedInputs(base, {
      ...base,
      tracked: { "a.ts": "2", "b.ts": "1" },
      untracked: { "new.ts": "1" },
      declarations: {},
    }),
  ).toEqual([
    { label: "tracked files", files: ["a.ts"] },
    { label: "untracked files", files: ["new.ts"] },
    { label: "declarations", files: ["c.d.ts"] },
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("runs listed tests apart from every other test, and passes only when both runs do", () => {
  using project = launcherFixture();
  NodeFS.cpSync(
    NodePath.join(import.meta.dirname, "lib"),
    NodePath.join(project.root, "scripts/lib"),
    { recursive: true, filter: (path) => !path.endsWith(".test.ts") },
  );
  const vitest = NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules/vite-plus"));
  for (const name of ["index", "node"]) {
    const real = NodeURL.pathToFileURL(NodePath.join(vitest, `dist/test/${name}.js`)).href;
    project.write(`node_modules/vite-plus/${name}.js`, `export * from ${JSON.stringify(real)};`);
  }
  project.write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({
      type: "module",
      exports: { "./bin": "./cli.js", "./test": "./index.js", "./test/node": "./node.js" },
    }),
  );
  const log = NodePath.join(project.root, "records/tests.log");
  const testFile = (names: ReadonlyArray<string>, failing: ReadonlyArray<string> = []) =>
    `import { appendFileSync } from "node:fs";
     import { it } from "vite-plus/test";
     const failing = ${JSON.stringify(failing)};
     for (const name of ${JSON.stringify(names)}) it(name, () => {
       appendFileSync(${JSON.stringify(log)}, process.ppid + " " + name + "\\n");
       if (failing.includes(name)) throw new Error("refused");
     });`;
  const names = ["links", "links twice", "reads"];
  project.write("packages/example/a.test.ts", testFile(names, ["links"]));
  project.write("packages/example/b.test.ts", testFile(["links elsewhere"]));
  const list = (message: string) =>
    project.write(
      "scripts/known-failures.windows.json",
      JSON.stringify([
        {
          file: "packages/example/a.test.ts",
          test: "links",
          error: [
            `Error: ${message}`,
            "{",
            "  constructor: 'Function<Error>',",
            "  toString: 'Function<toString>'",
            "}",
            'at if (failing.includes(name)) throw new Error("refused");',
          ],
          why: "Windows",
        },
      ]),
    );
  const run = () => {
    NodeFS.rmSync(log, { force: true });
    const result = project.run("", ["--compact"], { REAL_VITEST: vitest });
    const runs = Map.groupBy(
      NodeFS.readFileSync(log, "utf8").trim().split("\n"),
      (line) => line.split(" ", 1)[0],
    );
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      runs: [...runs.values()].map((lines) =>
        lines.map((line) => line.slice(line.indexOf(" ") + 1)),
      ),
    };
  };

  list("refused");
  const passed = run();
  expect(passed.status, passed.output).toBe(0);
  expect(passed.runs).toEqual([["links elsewhere"], ["links twice", "reads"], ["links"]]);
  list("another error");
  expect(run().status).toBe(1);
  list("refused");
  project.write("packages/example/a.test.ts", testFile(names, ["links", "reads"]));
  expect(run().status).toBe(1);
});

it("turns a run of listed tests into a pass only when each fails with its listed error", () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-known-")));
  const write = (file: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(root, file), content);
  try {
    NodeFS.cpSync(NodePath.join(import.meta.dirname, "lib"), NodePath.join(root, "scripts/lib"), {
      recursive: true,
      filter: (path) => !path.endsWith(".test.ts"),
    });
    write("package.json", JSON.stringify({ type: "module" }));
    NodeFS.mkdirSync(NodePath.join(root, "node_modules"));
    for (const name of ["effect", "vite-plus"]) {
      NodeFS.symlinkSync(
        NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
        NodePath.join(root, "node_modules", name),
        "junction",
      );
    }
    write(
      "a.test.ts",
      `import { afterAll, it } from "vite-plus/test";
       const kind = process.env.KIND;
       if (kind === "hook") afterAll(() => { throw new Error("hook"); });
       it("listed", () => {
         if (kind === "killed") process.kill(process.pid, "SIGKILL");
         if (kind === "passes") return;
         const type = kind === "other type" ? kind : "timeout";
         throw Object.assign(new Error("refused"), { type });
       });
       it("not listed", () => { throw new Error("must not run"); });`,
    );
    write("node_modules/b.test.ts", "export {};");
    const error = [
      "Error: refused",
      "{",
      "  constructor: 'Function<Error>',",
      "  toString: 'Function<toString>',",
      "  type: 'timeout'",
      "}",
      'at throw Object.assign(new Error("refused"), { type });',
    ];
    const run = (kind: string, reporter: string, ...args: ReadonlyArray<string>) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          "node_modules/vite-plus/bin/vp",
          "test",
          "run",
          `--reporter=./scripts/lib/${reporter}.ts`,
          ...args,
        ],
        { cwd: root, encoding: "utf8", env: { ...env, CI: "1", KIND: kind } },
      );
    const list = (test: string) =>
      write(
        "scripts/known-failures.windows.json",
        JSON.stringify([{ file: "a.test.ts", test, why: "Windows", error }]),
      );
    const listed = (kind: string, ...args: ReadonlyArray<string>) =>
      run(kind, "known-failures-reporter", "a.test.ts", "-t", "^(?:listed)$", ...args);

    list("listed");
    const met = listed("as listed");
    expect(met.status, met.stdout + met.stderr).toBe(0);
    expect(met.stdout).toContain("Known failures met in a.test.ts: 1");
    for (const [kind, problem] of [
      ["other type", "failed with another error than listed: a.test.ts > listed"],
      ["passes", "passed, so take it off"],
      ["hook", "failed outside its tests: a.test.ts"],
      ["killed", "gave no result: a.test.ts > listed"],
    ] as const) {
      const result = listed(kind);
      expect(result.status, kind).toBe(1);
      expect(result.stdout + result.stderr).toContain(problem);
    }
    const interrupted = listed("as listed", "--bail=1");
    expect(interrupted.status).toBe(1);
    expect(interrupted.stderr).toContain('Vitest ended it as "interrupted"');
    const leftOut = run(
      "",
      "picked-files-reporter",
      "node_modules/b.test.ts",
      "a.test.ts",
      "-t",
      "^$",
    );
    expect(leftOut.status).toBe(1);
    expect(leftOut.stderr).toContain(
      "no result (never ran, or was stopped): node_modules/b.test.ts",
    );
    list("renamed");
    const renamed = listed("as listed");
    expect(renamed.status).toBe(1);
    expect(renamed.stderr).toContain("listed, but no longer in the file: a.test.ts > renamed");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("fails React Compiler coverage when the -t filter ran no test", () => {
  using project = launcherFixture();
  project.write("apps/web/src/nested/value.ts", "export const value = 2;\n");
  const run = (totals: string) => project.run("", ["--compact"], { COMPILER_TOTALS: totals });

  for (const totals of [
    " Test Files  1 skipped (1)\n      Tests  1718 skipped (1718)",
    "\u001b[2m      Tests \u001b[22m \u001b[33m1718 skipped\u001b[39m\u001b[90m (1718)\u001b[39m",
  ]) {
    const skipped = run(totals);
    expect(skipped.status, skipped.stdout + skipped.stderr).toBe(1);
    expect(skipped.stdout).toContain("FAIL  react compiler (1 files)");
    expect(skipped.stdout).toContain("the -t filter matched 0 tests");
    expect(skipped.stdout).toContain('must use "/" path separators');
  }

  const ran = run("      Tests  1 passed | 1717 skipped (1718)");
  expect(ran.status, ran.stdout + ran.stderr).toBe(0);
  expect(ran.stdout).toContain("pass  react compiler (1 files)");
});

it("--no-tests skips sibling tests, keeps static checks, and never satisfies a default run", () => {
  using project = launcherFixture();
  const coverage = "apps/web/src/reactCompilerCoverage.test.ts";
  project.write("apps/web/src/value.ts", "export const value = 2;\n");
  project.write("apps/web/src/value.test.ts", "export {};\n");
  project.write(coverage, "export {};\n");
  project.write(".github/scripts/value.test.cjs", "");
  const calls = () => project.calls().map(({ args }) => args);
  const siblingRuns = () =>
    calls().filter((args) => args.includes("--passWithNoTests") || args.includes("--test"));

  const quick = project.run("", ["--no-tests"]);
  expect(quick.status, quick.stdout + quick.stderr).toBe(0);
  expect(siblingRuns()).toEqual([]);
  expect(quick.stdout).toContain("pass  format");
  expect(quick.stdout).toContain("pass  check");
  // The default run compiles through the changed coverage file; without it the filtered step must run.
  expect(calls().some((args) => args.includes(coverage) && args.includes("-t"))).toBe(true);
  expect(quick.stdout).toContain(
    '  tests skipped (--no-tests): run focused vp test run <file> -t "<name>"',
  );
  expect(quick.stdout).toContain("  cache: updated");
  expect(project.run("", ["--no-tests"]).stdout).toContain("  cache: hit");

  const full = project.run();
  expect(full.status, full.stdout + full.stderr).toBe(0);
  expect(full.stdout).not.toContain("  cache: hit");
  expect(full.stdout).not.toContain("tests skipped");
  expect(siblingRuns()).toHaveLength(2);
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("fails and names the files that change during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(1);
  expect(mutated.stdout).toContain("declarations (dist/generated.d.ts) changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");

  // The astro check step may create its own files, but not change ones that were there.
  const astro = { MUTATE_STEP: "run", MUTATE_FILE: "apps/marketing/.astro/types.d.ts" };
  const created = project.run("", ["--compact"], astro);
  expect(created.status, created.stdout + created.stderr).toBe(0);
  project.write(astro.MUTATE_FILE, "export {};\n");
  const edited = project.run("", ["--compact"], astro);
  expect(edited.status, edited.stdout + edited.stderr).toBe(1);
  expect(edited.stdout).toContain("(apps/marketing/.astro/types.d.ts) changed during the run");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});
