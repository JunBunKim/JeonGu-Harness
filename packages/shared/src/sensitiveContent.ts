export const REDACTED = "[redacted]";

const KEY = String.raw`(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|credential)`;
// Broad on purpose: only setup chats use this, where a false hit costs one hidden word.
const SECRETS: ReadonlyArray<readonly [pattern: RegExp, replacement: string]> = [
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  [
    /\b(?:sk-[\w-]{16,}|[sr]k_(?:live|test)_\w{16,}|gh[opsur]_\w{16,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|A(?:KIA|SIA)[A-Z\d]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|npm_\w{30,}|hf_\w{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g,
    REDACTED,
  ],
  [/\bBearer\s+[\w.~+/=-]{12,}/gi, `Bearer ${REDACTED}`],
  [/:\/\/[^\s/@:"']{1,200}:[^\s/@"']{1,500}@/g, `://${REDACTED}@`],
  // A quoted value may be short or hold spaces: `KEY="a b"`, `--key "a b"`, and `"--key=a b"` whole.
  [
    new RegExp(
      String.raw`((?:${KEY}[\w-]{0,40}=|--?[\w-]{0,40}${KEY}\s+)(\\?["']))(?:(?!\2)(?:\\.|.))+`,
      "gi",
    ),
    `$1${REDACTED}`,
  ],
  [
    new RegExp(
      String.raw`((\\?["'])-{0,2}[\w-]{0,40}${KEY}=)(?!\\?["'])(?:(?!\2)(?:\\.|.))+`,
      "gi",
    ),
    `$1${REDACTED}`,
  ],
  [new RegExp(String.raw`(--?[\w-]{0,40}${KEY}=)[^\s"'\\]+`, "gi"), `$1${REDACTED}`],
  // `KEY=value`, `"key": "value"` and `--key value`, but not prose such as "token: see the docs".
  [
    // Stops before a backslash that escapes a closing quote.
    new RegExp(String.raw`(${KEY}[\w-]{0,40}=["']?)(?:[^\s"',;&\\]|\\(?!["'])){8,}`, "gi"),
    `$1${REDACTED}`,
  ],
  [new RegExp(String.raw`(${KEY}[\w-]{0,40}\\?["']\s*:\s*\\?["'])[^"'\\]+`, "gi"), `$1${REDACTED}`],
  [
    new RegExp(String.raw`(${KEY}[\w-]{0,40}\s*:\s*)(?=[^\s"',;]*\d)[^\s"',;]{8,}`, "gi"),
    `$1${REDACTED}`,
  ],
  [
    new RegExp(String.raw`(--?[\w-]{0,40}${KEY}\s+["']?)[^\s"'-][^\s"']{7,}`, "gi"),
    `$1${REDACTED}`,
  ],
  // `["--token", "value"]` inside a string, as in arguments sent as JSON text.
  [
    new RegExp(String.raw`(\\?["']--?[\w-]{0,40}${KEY}\\?["']\s*,\s*\\?["'])[^"'\\]+`, "gi"),
    `$1${REDACTED}`,
  ],
];
/** One whole argument such as `--password=a b`, whose value runs to its end. */
const SECRET_ARGUMENT = new RegExp(String.raw`^(-{0,2}[\w-]{0,40}${KEY}=)[\s\S]+$`, "i");
const SECRET_NAME = new RegExp(String.raw`^-{0,2}[\w-]{0,40}${KEY}$`, "i");

/** `text` with anything that looks like a credential replaced. */
export const redactSecrets = (text: string): string =>
  SECRETS.reduce((clean, [pattern, replacement]) => clean.replace(pattern, replacement), text);

const scrub = (value: unknown, name: unknown): unknown => {
  if (typeof value === "string")
    return typeof name === "string" && SECRET_NAME.test(name) && value !== ""
      ? REDACTED
      : redactSecrets(value.replace(SECRET_ARGUMENT, `$1${REDACTED}`));
  if (Array.isArray(value))
    return value.map((item, index) => {
      // An argument list names a secret in one flag and holds it in the next item.
      const before: unknown = value[index - 1];
      return scrub(item, typeof before === "string" && before.startsWith("-") ? before : undefined);
    });
  // Dates and other instances have no text to scrub, and copying one would break it.
  if (value === null || typeof value !== "object" || !isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redactSecrets(key), scrub(item, key)]),
  );
};
const isPlainObject = (value: object) => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** {@link redactSecrets} over every string in plain data, and over values a key or flag names as secret. */
export const scrubSecrets = <A>(value: A): A => scrub(value, undefined) as A;

export const hasSecrets = (value: unknown): boolean =>
  JSON.stringify(scrubSecrets(value)) !== JSON.stringify(value);

export const TEAM_SETTINGS_TOOL = "t3_propose_team_settings";
const namesTool = (value: unknown) =>
  typeof value === "string" && value.includes(TEAM_SETTINGS_TOOL);

/**
 * A provider's timeline item as it may be stored. A call to the team settings tool can hold a
 * secret its server then refuses, so the call is scrubbed however the agent made it: directly,
 * through `tool_call`, or as a command.
 */
export const withoutTeamSettingsSecrets = <Item extends { readonly type: string }>(
  item: Item,
): Item => {
  const { toolName, title, prompt, input } = item as Readonly<Record<string, unknown>>;
  // Only these fields name a tool. A running command's output is long and re-sent often.
  const called =
    [toolName, title, prompt, input].some(namesTool) ||
    (typeof input === "object" && input !== null && Object.values(input).some(namesTool));
  return called ? scrubSecrets(item) : item;
};
