import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { testReportHeader } from "./cached-tests.ts";

export const KNOWN_FAILURES_PATH = "scripts/known-failures.windows.json";

const KnownFailure = Schema.Struct({
  file: Schema.NonEmptyString,
  /** The full name, with its suites, as Vitest prints it. */
  test: Schema.NonEmptyString,
  /** Must match line for line. Only the placeholders below stand for text that varies. */
  error: Schema.NonEmptyArray(Schema.String),
  why: Schema.NonEmptyString,
});
export type KnownFailure = typeof KnownFailure.Type;

export const TestRunRecord = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      /** Errors outside its tests: loading, hooks, unfinished tests. */
      broken: Schema.Array(Schema.String),
      tests: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          state: Schema.Literals(["passed", "failed", "skipped", "pending"]),
          error: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  /** Files test:cached knows passed, replayed ones included, without their single tests. */
  passed: Schema.Array(Schema.String),
  /** Errors outside every file. */
  errors: Schema.Array(Schema.String),
  exitCode: Schema.Number,
});
export type TestRunRecord = typeof TestRunRecord.Type;

const decodeList = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(KnownFailure)));
const entryKey = (file: string, test: string) => `${file} > ${test}`;

export const readKnownFailures = Effect.fn("readKnownFailures")(function* (text: string) {
  const entries = yield* decodeList(text).pipe(
    Effect.mapError((error) => `${KNOWN_FAILURES_PATH} is not a valid list: ${error.message}`),
  );
  const keys = entries.map(({ file, test }) => entryKey(file, test));
  const repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  if (repeated) return yield* Effect.fail(`${KNOWN_FAILURES_PATH} lists ${repeated} twice.`);
  return entries;
});

// The reporter writes {{repo}}, {{temp}} and {{home}} itself. A person puts these in an entry,
// each only where that error varies, so every other difference is another error.
const placeholders: Record<string, string> = {
  // The end Node gives a temp folder's name.
  "{{random}}": "[A-Za-z0-9]{6}",
  // A UUID or a longer hex id.
  "{{id}}": "(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8,64})",
  // An ISO time or a duration.
  "{{time}}": String.raw`(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?|\d+(?:\.\d+)?m?s)`,
};

export const isListedError = (listed: ReadonlyArray<string>, actual: ReadonlyArray<string>) =>
  new RegExp(
    `^${listed
      .join("\n")
      .split(/(\{\{\w+\}\})/)
      .map((part) => placeholders[part] ?? RegExp.escape(part))
      .join("")}$`,
  ).test(actual.join("\n"));

/** Decides a test step from its records alone. Anything the list does not explain is a problem. */
export function judgeTests(
  list: ReadonlyArray<KnownFailure>,
  picked: ReadonlyArray<string>,
  records: ReadonlyArray<TestRunRecord>,
  commandPassed: boolean,
) {
  const listed = new Map(list.map((entry) => [entryKey(entry.file, entry.test), entry]));
  const files = records.flatMap((record) => record.files);
  // Passing as a whole does not show whether a listed test ran, so its file needs its own record.
  const passed = records
    .flatMap((record) => record.passed)
    .filter((file) => !list.some((entry) => entry.file === file));
  const reported = new Set([...files.map(({ file }) => file), ...passed]);
  const problems = picked
    .filter((file) => !reported.has(file))
    .map((file) => `no result (never ran, or was stopped): ${file}`);
  const unexplained: Array<Omit<KnownFailure, "error"> & { error: ReadonlyArray<string> }> = [];
  const met: Array<string> = [];
  const ran = new Set<string>();
  for (const { file, broken, tests } of files) {
    if (broken.length > 0)
      problems.push([`failed outside its tests: ${file}`, ...broken].join("\n"));
    for (const { name, state, error } of tests) {
      const key = entryKey(file, name);
      const entry = listed.get(key);
      if (state === "passed" || state === "failed") ran.add(key);
      if (state === "passed" && entry)
        problems.push(`passed, so take it off ${KNOWN_FAILURES_PATH}: ${key}`);
      if (state !== "failed") continue;
      if (entry && isListedError(entry.error, error)) met.push(key);
      else {
        problems.push(`${entry ? "failed with another error than listed" : "failed"}: ${key}`);
        unexplained.push({ file, test: name, error, why: entry?.why ?? "" });
      }
    }
  }
  for (const { files, errors, exitCode } of records) {
    problems.push(...errors.map((error) => `error outside every test file: ${error}`));
    const failed = files.some(
      ({ broken, tests }) => broken.length > 0 || tests.some(({ state }) => state === "failed"),
    );
    if (exitCode !== 0 && !(exitCode === 1 && (failed || errors.length > 0)))
      problems.push(
        `exit code ${exitCode} that no test explains: ${files.map(({ file }) => file).join(", ") || "no file ran"}`,
      );
  }
  if (!commandPassed && records.every(({ exitCode }) => exitCode === 0))
    problems.push("the test command failed, though no test did");
  const idle = list.filter(
    ({ file, test }) => picked.includes(file) && !ran.has(entryKey(file, test)),
  );
  return {
    met,
    idle: idle.map(({ file, test }) => entryKey(file, test)),
    report:
      problems.length === 0
        ? undefined
        : [
            testReportHeader,
            ...problems.map((problem) => `  ${problem.replaceAll("\n", "\n    ")}`),
            ...(unexplained.length > 0
              ? ["Those failures, as the list writes them:", JSON.stringify(unexplained, null, 2)]
              : []),
          ].join("\n"),
  };
}
