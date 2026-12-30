// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Vitest loads this reporter outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from "vite-plus/test/node";

import { testReportHeader } from "./cached-tests.ts";
import { isListedError, KNOWN_FAILURES_PATH, readKnownFailures } from "./known-failures.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
const repoPath = (path: string) => NodePath.relative(root, path).replaceAll("\\", "/");

// The home folder can hold the others, so it comes last.
const folders = [
  ["{{repo}}", root],
  ["{{temp}}", NodeFS.realpathSync.native(NodeOS.tmpdir())],
  ["{{temp}}", NodeOS.tmpdir()],
  ["{{home}}", NodeOS.homedir()],
].map(([name, path]) => {
  // Escaped text and file URLs write the same path with other separators.
  const segments = path!.split(/[\\/]+/).filter(Boolean);
  const pattern = segments.map((segment) => RegExp.escape(segment)).join(String.raw`(?:\\+|/)`);
  const start = path!.startsWith("/") ? "/" : "";
  return [name!, new RegExp(`${start}${pattern}(?![\\w-])`, "gi")] as const;
});

/** Where in the test file the error came from, by its code, since line numbers move with every edit. */
function positions(stacks: SerializedError["stacks"], file: string) {
  return (stacks ?? []).flatMap((frame) => {
    if (repoPath(frame.file) !== file) return [];
    const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8").split(/\r?\n/);
    const code = source[frame.line - 1]?.trim() ?? "";
    let count = 1;
    for (let line = frame.line - 2; line >= 0; line -= 1) {
      if (/^\s*(?:it|test)\b[.\w]*\(/.test(source[line]!)) break;
      if (source[line]!.trim() === code) count += 1;
    }
    return [`at ${code}${count > 1 ? ` (time ${count} in this test)` : ""}`];
  });
}

function dropStacks(value: unknown, seen = new Set<unknown>()) {
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  if ("message" in value) {
    Reflect.deleteProperty(value, "stack");
    Reflect.deleteProperty(value, "stacks");
  }
  for (const child of Object.values(value)) dropStacks(child, seen);
}

/** Everything Vitest reports about an error except its stack traces, so two errors match only if they are the same. */
function describeError(error: SerializedError, file: string) {
  const copy = structuredClone(error);
  dropStacks(copy);
  // Thrown values that are not errors have none of these.
  const { name, message, diff, ...rest } = Object(copy) as Partial<SerializedError>;
  const text = [
    `${name}: ${message}`,
    NodeUtil.inspect(typeof copy === "object" ? rest : copy, {
      depth: Infinity,
      maxArrayLength: Infinity,
      maxStringLength: Infinity,
      breakLength: Infinity,
      compact: false,
      sorted: true,
    }),
    ...(typeof diff === "string" ? [NodeUtil.stripVTControlCharacters(diff)] : []),
    ...positions(error.stacks, file),
  ].join("\n");
  return folders
    .reduce((result, [folder, path]) => result.replace(path, folder), text)
    .split(/\r?\n/);
}

/**
 * Turns the run of one file's listed tests into a pass when each failed with its listed error.
 * Nothing else changes the exit code, so a run that is killed or breaks at any point still fails.
 */
export default class KnownFailuresReporter implements Reporter {
  async onTestRunEnd(
    modules: ReadonlyArray<TestModule>,
    unhandled: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ) {
    const list = await Effect.runPromise(
      readKnownFailures(NodeFS.readFileSync(NodePath.join(root, KNOWN_FAILURES_PATH), "utf8")),
    );
    const problems = unhandled.map(({ message }) => [`error outside its tests: ${message}`]);
    const others: Array<object> = [];
    let met = 0;
    for (const module of modules) {
      const file = repoPath(module.moduleId);
      for (const suite of [module, ...module.children.allSuites()]) {
        for (const error of suite.errors())
          problems.push([`failed outside its tests: ${file}`, ...describeError(error, file)]);
      }
      const entries = new Map(list.flatMap((e) => (e.file === file ? [[e.test, e] as const] : [])));
      const tests = [...module.children.allTests()];
      for (const test of entries.keys()) {
        if (!tests.some(({ fullName }) => fullName === test))
          problems.push([`listed, but no longer in the file: ${file} > ${test}`]);
      }
      for (const test of tests) {
        const { state, errors } = test.result();
        const name = `${file} > ${test.fullName}`;
        const entry = entries.get(test.fullName);
        if (state === "skipped") {
          if (entry) console.log(`Known failure not met, it skipped itself: ${name}`);
          continue;
        }
        const error = (errors ?? []).flatMap((each) => describeError(each, file));
        if (state === "failed" && entry && isListedError(entry.error, error)) met += 1;
        else if (state === "failed") {
          problems.push([`failed with another error than listed: ${name}`]);
          others.push({ file, test: test.fullName, error, why: entry?.why ?? "" });
        } else if (state === "passed")
          problems.push([`passed, so take it off ${KNOWN_FAILURES_PATH}: ${name}`]);
        else problems.push([`gave no result: ${name}`]);
      }
      console.log(`Known failures met in ${file}: ${met}`);
    }
    // Known failures make a finished run "failed". One whose tests all skipped themselves is "passed".
    if (reason !== (met > 0 ? "failed" : "passed"))
      problems.push([`the run did not finish, Vitest ended it as "${reason}"`]);
    if (problems.length === 0 && modules.length > 0) {
      process.exitCode = undefined;
      return;
    }
    process.exitCode = 1;
    console.error(
      [
        testReportHeader,
        ...problems.map((problem) => `  ${problem.join("\n    ")}`),
        ...(others.length > 0
          ? ["Those failures, as the list writes them:", JSON.stringify(others, null, 2)]
          : []),
      ].join("\n"),
    );
  }
}
