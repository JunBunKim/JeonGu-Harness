// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone script with no Effect runtime: shells out to the test runner and prints its results
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  matchesTestPath,
  orphanedRunErrors,
  readCachedTests,
  readRunSummary,
  settledTasks,
  testReport,
  testResultsDirectory,
} from "./lib/cached-tests.ts";
import type { TestRunRecord } from "./lib/known-failures.ts";
import { shardedTestFiles } from "./lib/sharded-tests.ts";
import { enterWorkload } from "./lib/windows-workload.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
// `.bin/vp` is a shell script, which Windows cannot start.
const vp = NodePath.join(root, "node_modules/vite-plus/bin/vp");
const { values, positionals } = NodeUtil.parseArgs({
  args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
  allowPositionals: true,
  options: {
    "group-size": { type: "string", default: "1" },
    concurrency: { type: "string", default: "1" },
    shard: { type: "string" },
    fresh: { type: "boolean", default: false },
    "verify-hits": { type: "string", default: "0" },
    uncached: { type: "string", multiple: true, default: [] },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(
    "vp run test:cached [--fresh] [--group-size 1] [--concurrency 1] [--shard index/count] [--uncached file] [test files or directories]",
  );
  process.exit(0);
}
const groupSize = Number(values["group-size"]);
const concurrency = Number(values.concurrency);
const verifyHits = Number(values["verify-hits"]);
if (!Number.isSafeInteger(verifyHits) || verifyHits < 0)
  throw new Error("Invalid verification count");
if (![groupSize, concurrency].every((value) => Number.isSafeInteger(value) && value > 0)) {
  throw new Error("Group size and concurrency must be positive integers");
}
if (values.shard && positionals.length !== 1) {
  throw new Error("Sharding requires exactly one test project directory");
}
// Git lists files with forward slashes on every platform.
const repoPath = (path: string) =>
  NodePath.relative(root, NodePath.resolve(path)).replaceAll("\\", "/");
const candidates = values.shard
  ? (await shardedTestFiles(NodePath.resolve(positionals[0]!), values.shard)).map((file) =>
      repoPath(file),
    )
  : NodeChildProcess.execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ).split("\0");
const filters = positionals.map(repoPath);
const isSelectable = (file: string) =>
  /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file) &&
  !file.startsWith(".repos/") &&
  matchesTestPath(file, filters) &&
  NodeFS.existsSync(NodePath.join(root, file));
if (values.shard) {
  const rejected = candidates.filter((file) => !isSelectable(file));
  if (rejected.length)
    throw new Error(`Discovered tests cannot be selected: ${rejected.join(", ")}`);
}
const files = [...new Set(candidates)].filter(isSelectable);
const unmatched = values.shard
  ? []
  : filters.filter((filter) => !files.some((file) => matchesTestPath(file, [filter])));
if (files.length === 0 || unmatched.length > 0) {
  console.error(`No test files matched ${unmatched.join(", ")}`.trimEnd());
  process.exit(values.shard ? 0 : 1);
}
const failed: Array<string> = [];
let pending = files;
const results = process.env[testResultsDirectory];
const ending = { passed: [] as Array<string>, errors: [] as Array<string>, finished: false };
// Also covers a refused start and the low-memory watchdog's process.exit(). check:changed prints a
// step's stderr after its stdout, so only stderr puts this last there.
process.once("exit", (exitCode) => {
  if (failed.length + pending.length > 0) NodeFS.writeSync(2, `\n${testReport(failed, pending)}\n`);
  if (!results || !ending.finished) return;
  const { passed } = ending;
  const errors = [...ending.errors, ...orphanedRunErrors()];
  const record: TestRunRecord = { files: [], cached: { passed, failed }, errors, exitCode };
  NodeFS.writeFileSync(NodePath.join(results, "cached.json"), JSON.stringify(record));
});
// Node prints an uncaught error after the exit handlers, which would put it below the report.
process.once("uncaughtException", (error) => {
  console.error(error);
  ending.errors.push(String(error));
  process.exitCode = 1;
});
// The cached tasks start in their package folders, where the test config does not queue them itself.
const budget = await enterWorkload("test");
budget?.begin("vitest", files);
console.log(
  `Cached tests: ${files.length} files, ${groupSize} per task, concurrency ${concurrency}`,
);
const taskLabel = /^(?:\u001b\[\d+m)*\[\S+#(test-cache[:\w]*)\](?:\u001b\[\d+m)* /;
const failedPath = /^ FAIL .*?(\S+\.(?:test|spec|story)\.[cm]?[jt]sx?)(?:\s|$)/;
async function runTasks(env: NodeJS.ProcessEnv, taskFiles: Map<string, Array<string>>) {
  const log = concurrency === 1 ? "interleaved" : "labeled";
  const args = [vp, "run", "--concurrency-limit", String(concurrency), "--log", log, "test-cache"];
  const printedFailed = new Set<string>();
  // One at a time, vp kills no running task, so its output is not needed to tell failures apart.
  if (concurrency === 1) {
    const result = NodeChildProcess.spawnSync(process.execPath, args, {
      cwd: root,
      env,
      stdio: "inherit",
    });
    if (result.error) console.error(result.error);
    return { status: result.status, printedFailed };
  }
  const child = NodeChildProcess.spawn(process.execPath, args, {
    cwd: root,
    env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  // Drops the labels again: GitHub reads its `::error` commands only at the start of a line.
  const relay = (input: NodeJS.ReadableStream, output: NodeJS.WritableStream) =>
    NodeReadline.createInterface({ input, crlfDelay: Infinity }).on("line", (line) => {
      const [label = "", task = ""] = taskLabel.exec(line) ?? [];
      const text = line.slice(label.length);
      const path = failedPath.exec(NodeUtil.stripVTControlCharacters(text))?.[1];
      if (path && taskFiles.get(task)?.some((file) => file.endsWith(path))) printedFailed.add(task);
      output.write(`${text}\n`);
    });
  relay(child.stdout, process.stdout);
  relay(child.stderr, process.stderr);
  const status = await new Promise<number | null>((resolve) => {
    child.once("error", (error) => {
      console.error(error);
      resolve(null);
    });
    child.once("close", resolve);
  });
  return { status, printedFailed };
}
async function runCachedTests(requestFile: string) {
  const env = { ...process.env, T3_CACHED_TESTS_FILE: requestFile };
  const cacheRoot =
    process.env.VITE_CACHE_PATH || NodePath.join(root, "node_modules/.vite/task-cache");
  const uncached = values.fresh ? files : values.uncached.map(repoPath);
  const started = performance.now();
  const passed: ReturnType<typeof settledTasks>["passed"] = [];
  const describeFailure = (group: Array<string>) =>
    group.length === 1 ? group[0]! : `one or more of ${group.join(", ")}`;
  let taskFiles = new Map<string, Array<string>>();
  let status = 0;
  // `vp run` cannot continue past a failure, so each pass runs what the one before it left.
  while (pending.length > 0) {
    const run = NodeCrypto.randomBytes(16).toString("hex");
    NodeFS.writeFileSync(requestFile, JSON.stringify({ run, files: pending, groupSize, uncached }));
    ({ taskFiles } = readCachedTests(requestFile));
    const result = await runTasks(env, taskFiles);
    status ||= result.status ?? 1;
    if (result.status !== 0 && result.status !== 1)
      ending.errors.push(`vp run ended with exit code ${result.status}`);
    const summary = readRunSummary(cacheRoot, run);
    if (!summary) {
      console.error(`No task summary from this run in ${cacheRoot}`);
      break;
    }
    const settled = settledTasks(summary, result.printedFailed);
    passed.push(...settled.passed);
    ending.passed.push(...settled.passed.flatMap((task) => taskFiles.get(task.task_name) ?? []));
    const failures = settled.failed.flatMap((task) => {
      const group = taskFiles.get(task.task_name);
      return group ? [group] : [];
    });
    failed.push(...failures.map(describeFailure));
    for (const { task_name, result } of settled.failed) {
      const code = result.Spawned?.outcome.Failed?.exit_code;
      if (code !== 1)
        ending.errors.push(`${taskFiles.get(task_name)?.join(", ")} ended with exit code ${code}`);
    }
    const done = new Set([
      ...settled.passed.flatMap((task) => taskFiles.get(task.task_name) ?? []),
      ...failures.flat(),
    ]);
    pending = pending.filter((file) => !done.has(file));
    if (result.status === 0 || done.size === 0) break;
    if (pending.length > 0) console.log(`Continuing with the other ${pending.length} test files`);
  }
  if (pending.length > 0) status ||= 1;
  const cacheRunMs = performance.now() - started;
  if (verifyHits > 0) {
    const rank = (task: string) =>
      NodeCrypto.createHash("sha256")
        .update(
          `${process.env.GITHUB_RUN_ID || "local"}:${process.env.GITHUB_RUN_ATTEMPT || "1"}:${task}`,
        )
        .digest("hex");
    const hits = passed.filter((task) => task.result.CacheHit);
    const verify = hits
      .map((task) => ({ task, rank: rank(task.task_name) }))
      .sort((a, b) => a.rank.localeCompare(b.rank))
      .slice(0, verifyHits)
      .map((entry) => entry.task);
    const verification: Array<{ task: string; exitCode: number; durationMs: number }> = [];
    if (status === 0) {
      for (const task of verify) {
        console.log(`Verifying cached result without cache: ${task.task_name}`);
        const start = performance.now();
        const audit = NodeChildProcess.spawnSync(
          process.execPath,
          [vp, "run", "--no-cache", "--remote-cache", "off", task.task_name],
          { cwd: root, env, stdio: "inherit" },
        );
        if (audit.error) throw audit.error;
        verification.push({
          task: task.task_name,
          exitCode: audit.status ?? 1,
          durationMs: performance.now() - start,
        });
        if (audit.status !== 0) {
          status = audit.status ?? 1;
          failed.push(describeFailure(taskFiles.get(task.task_name)!));
        }
      }
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const remote = hits.filter((task) => task.result.CacheHit?.source === "Remote").length;
      const savedMs = hits.reduce(
        (total, task) => total + (task.result.CacheHit?.saved_duration_ms ?? 0),
        0,
      );
      NodeFS.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Server test cache (${values.shard || "unsharded"})\n\n` +
          `${files.length} files selected; ${hits.length} hits (${remote} remote); ${(savedMs / 1000).toFixed(1)}s task runtime avoided; ${(cacheRunMs / 1000).toFixed(1)}s elapsed.\n\n` +
          `${verification.length} cached results re-executed without cache; ${verification.filter((audit) => audit.exitCode !== 0).length} verification failures.\n`,
      );
    }
  }
  process.exitCode = status;
  ending.finished = true;
}

// Hit verification re-reads the request through vite.config.ts, so the directory outlives the first run.
await Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requestFile = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-cached-tests-" }),
    "request.json",
  );
  yield* Effect.promise(() => runCachedTests(requestFile));
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);
