// oxlint-disable effecttsgo/node-builtin-import -- Vitest loads this reporter outside any Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from "vite-plus/test/node";

import { orphanedRunErrors, testResultsDirectory } from "./cached-tests.ts";
import type { TestRunRecord } from "./known-failures.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
const repoPath = (path: string) => NodePath.relative(root, path).replaceAll("\\", "/");

// The home folder can hold the others, so it comes last.
const folders = [
  ["{{repo}}", root],
  ["{{temp}}", NodeFS.realpathSync.native(NodeOS.tmpdir())],
  ["{{temp}}", NodeOS.tmpdir()],
  ["{{home}}", NodeOS.homedir()],
].map(([name, path]) => {
  // JSON and file URLs write the same path with other separators.
  const segments = path!.split(/[\\/]+/).filter(Boolean);
  const pattern = segments.map((segment) => RegExp.escape(segment)).join(String.raw`(?:\\+|/)`);
  const start = path!.startsWith("/") ? "/" : "";
  return [name!, new RegExp(`${start}${pattern}(?![\\w-])`, "gi")] as const;
});

const lines = (text: string) =>
  folders
    .reduce((result, [name, path]) => result.replace(path, name), text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd());

// Vitest adds these, or they repeat what the other lines already say.
const repeatedProperty =
  /^(?:name|message|stacks?|cause|diff|toString|constructor|showDiff|ok|operator|type|codeFrame|__vitest\w*)$/;

/** Where in the test file the error came from, by its code, since line numbers move with every edit. */
function positions(error: SerializedError, file: string) {
  return (error.stacks ?? []).flatMap((frame) => {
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

function describeError(error: SerializedError, file: string): Array<string> {
  if (typeof error !== "object" || error === null) return lines(String(error));
  const seen = new WeakSet<object>();
  const properties = JSON.stringify(
    Object.fromEntries(
      Object.entries(error).filter(
        ([key]) =>
          !repeatedProperty.test(key) &&
          !(error.diff !== undefined && (key === "actual" || key === "expected")),
      ),
    ),
    (key, value: unknown) => {
      if (key === "stack" || key === "stacks") return undefined;
      if (typeof value !== "object" || value === null) return value;
      if (seen.has(value)) return "[seen above]";
      seen.add(value);
      return value;
    },
  );
  const text = [
    `${error.name ?? "Error"}: ${error.message}`,
    ...(properties === "{}" ? [] : [properties]),
    ...(typeof error.diff === "string" ? [error.diff] : []),
    ...positions(error, file),
  ].join("\n");
  return [
    ...lines(NodeUtil.stripVTControlCharacters(text)),
    ...(error.cause ? ["Caused by:", ...describeError(error.cause, file)] : []),
  ];
}

function describeModule(module: TestModule) {
  const file = repoPath(module.moduleId);
  const tests = [...module.children.allTests()].map((test) => {
    const { state, errors } = test.result();
    return {
      name: test.fullName,
      state,
      error: (errors ?? []).flatMap((error) => describeError(error, file)),
    };
  });
  const suites = [module, ...module.children.allSuites()];
  return {
    file,
    tests,
    broken: [
      ...suites.flatMap((suite) => suite.errors()).flatMap((error) => describeError(error, file)),
      ...tests.filter(({ state }) => state === "pending").map(({ name }) => `Unfinished: ${name}`),
      ...(["pending", "queued"].includes(module.state()) ? ["The file did not finish."] : []),
    ],
  };
}

// Vitest sets its exit code before onTestRunEnd, so any other code at the end is a later error.
const TESTS_FAILED = 99;

/** Records every test's result and error for check:changed, which Vitest's JSON reporter leaves out for hooks, crashes and causes. */
export default class TestResultsReporter implements Reporter {
  onTestRunEnd(
    modules: ReadonlyArray<TestModule>,
    unhandled: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ) {
    const record: Omit<TestRunRecord, "exitCode"> = {
      files: modules.map(describeModule),
      errors: [
        ...unhandled.map((error) => describeError(error, "").join("\n")),
        ...(reason === "interrupted" ? ["The run was interrupted."] : []),
      ],
    };
    if (process.exitCode === 1) process.exitCode = TESTS_FAILED;
    // Written last, so a process that dies early leaves no record and its files count as missing.
    process.once("exit", (code) => {
      const exitCode = code === TESTS_FAILED ? 1 : code;
      process.exitCode = exitCode;
      const errors = [...record.errors, ...orphanedRunErrors()];
      if (exitCode === code && code !== 0)
        errors.push(`Vitest failed after its tests ended, with exit code ${code}.`);
      const name = `${NodeCrypto.randomUUID()}.json`;
      NodeFS.writeFileSync(
        NodePath.join(process.env[testResultsDirectory]!, name),
        JSON.stringify({ ...record, errors, exitCode } satisfies TestRunRecord),
      );
    });
  }
}
