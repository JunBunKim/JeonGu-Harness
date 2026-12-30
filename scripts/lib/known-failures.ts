import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const KNOWN_FAILURES_PATH = "scripts/known-failures.windows.json";

const KnownFailure = Schema.Struct({
  file: Schema.NonEmptyString,
  /** The full name, with its suites, as Vitest prints it. */
  test: Schema.NonEmptyString,
  /** Must match line for line. Only the placeholders below stand for text that varies. */
  error: Schema.NonEmptyArray(Schema.String),
  why: Schema.NonEmptyString,
});

const List = Schema.Array(KnownFailure).check(
  Schema.makeFilter((list) => {
    const keys = list.map(({ file, test }) => `${file} > ${test}`);
    const twice = keys.find((key, index) => keys.indexOf(key) !== index);
    return twice && `it lists this test twice: ${twice}`;
  }),
);
const decodeList = Schema.decodeEffect(Schema.fromJsonString(List));

export const readKnownFailures = (text: string) =>
  decodeList(text).pipe(
    Effect.mapError((error) => `${KNOWN_FAILURES_PATH} is not a valid list: ${error.message}`),
  );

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
  ).test(actual.join("\n")) && actual.length > 0;
