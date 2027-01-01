// oxlint-disable effecttsgo/node-builtin-import -- the canonical hash must match Python's hashlib synchronously.
// The server's proposal gate: the same decisions as T3 Setup's pinned `proposal_gate.py` and
// `t3_registry.review_children_matching`, read from T3's own database. ProposalGate.parity.test.ts
// runs both on the same fixtures and lists the wording and path pins that differ.
// Python's `re` treats only "\n" as a line break and has its own whitespace and word classes, so
// lines are split by hand and those classes are spelled out here.
import { reportsRequestedModel } from "@t3tools/provider-core/server/subagentProjection";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "node:crypto";
import {
  type OrchestrationV2ProposalGateStatus,
  OrchestrationV2ReviewStatus,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const MIN_RECAP_CHARS = 10;
export const PREMISE_CHECK_ROUNDS = 2;
export const MAX_PROPOSAL_REJECTED_ROUNDS = 2;
export const MAX_BUILD_REJECTED_ROUNDS = 5;
export const PROPOSAL_CAP_CUTOFF_UTC = "2026-12-12T20:00:00Z";
export const SCHEMA_CUTOFF_UTC = "2026-12-17T21:49:45Z";
export const CHAT_REPLY_REMINDER =
  "CHAT_REPLY: End your chat reply at the bottom with ## Summary " +
  "(You want: the user's goal/problem in your own words, not what you did; Changes:; Decision:).";
/** The em dash between a code and its reason, as `proposal_gate.py` prints it. */
const DASH = String.fromCharCode(0x2014);
export const PROPOSAL_DRAFT_MAX_BYTES = 256 * 1024;
export const PROPOSAL_SUMMARY_MAX_BYTES = 4 * 1024;

export class ProposalGateDbError extends Schema.TaggedError<ProposalGateDbError>()(
  "ProposalGateDbError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    const cause = this.cause;
    const detail =
      cause instanceof Error ? cause.message : cause === undefined ? "unknown" : String(cause);
    return `T3's thread registry could not be read (${detail})`;
  }
}

export const BLOCKED_GATE_CODES = [
  "NO_REVIEW",
  "SAME_FAMILY",
  "REVIEW_RUNNING",
  "MISSING_VERDICT_LINE",
  "REVIEW_REJECTED",
  "MODEL_MISMATCH",
  "CHANGES_NEED_CONFIRMATION",
  "HEADING_AFTER_REVIEW_HISTORY",
  "MISSING_SUMMARY",
  "MISSING_FACTUAL_SCHEMA",
  "DB_UNAVAILABLE",
  "INVALID_UTF8",
  "TWO_ROUND_CAP_REACHED",
  "FIVE_ROUND_CAP_REACHED",
  "PREMISE_CHECK_REQUIRED",
  "INVALID_CAP_CUTOFF",
  "INVALID_SCHEMA_CUTOFF",
] as const;

export type GateCode =
  | "READY"
  | "SPLIT"
  | "NO_REVIEW"
  | "SAME_FAMILY"
  | "REVIEW_RUNNING"
  | "MISSING_VERDICT_LINE"
  | "REVIEW_REJECTED"
  | "MODEL_MISMATCH"
  | "CHANGES_NEED_CONFIRMATION"
  | "HEADING_AFTER_REVIEW_HISTORY"
  | "MISSING_SUMMARY"
  | "MISSING_FACTUAL_SCHEMA"
  | "DB_UNAVAILABLE"
  | "INVALID_UTF8"
  | "TWO_ROUND_CAP_REACHED"
  | "FIVE_ROUND_CAP_REACHED"
  | "PREMISE_CHECK_REQUIRED"
  | "INVALID_CAP_CUTOFF"
  | "INVALID_SCHEMA_CUTOFF";

export type Family = "claude" | "codex" | "gemini";
/** A named model outside the three families can ask for a review, but never give one. */
export type AuthorFamily = Family | "other";
export type Verdict = "ACCEPT" | "ACCEPT WITH CHANGES" | "REJECT";

/** Python's `str` whitespace (`\s`), which differs from JavaScript's: it has U+001C-U+001F and U+0085 but not U+FEFF. */
const PY_SPACE =
  "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_SPACE_RUN = new RegExp(`[${PY_SPACE}]+`, "gu");
const PY_TRIM_RE = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "gu");
const QUOTE_TRIM_RE = /^[`"']+|[`"']+$/gu;
const PY_RECAP_STRIP = new RegExp(`[${PY_SPACE}*_\`]+`, "gu");
const PY_FACTUAL_STRIP = new RegExp(`[${PY_SPACE}*_\`#|>-]+`, "gu");
/**
 * Compile a single-line regex with Python 3.15 `re.IGNORECASE` parity (and `/s` `dotAll` so `.`
 * matches `U+2028`/`U+2029` just like Python's `.`). Across all 1,112,064 Unicode scalars and all
 * 26 ASCII letters, the only difference between Python `re.IGNORECASE` and JS `/iu` is ASCII
 * `i`/`I` matching Turkish `İ` (`U+0130`) and `ı` (`U+0131`).
 */
function pyIgnoreCaseLineRe(pattern: string): RegExp {
  let expanded = "";
  let inClass = false;
  for (let idx = 0; idx < pattern.length; idx++) {
    const ch = pattern[idx]!;
    if (ch === "\\" && idx + 1 < pattern.length) {
      expanded += ch + pattern[idx + 1]!;
      idx += 1;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      expanded += ch;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      expanded += ch;
      continue;
    }
    if (!inClass && (ch === "i" || ch === "I")) {
      expanded += "[iI\\u0130\\u0131]";
    } else {
      expanded += ch;
    }
  }
  return new RegExp(expanded, "isu");
}

/** Python's Unicode `\w`: letters, numbers and underscore; omits `/i` so `\p{L}` never expands to `U+0345`. */
export const SHA64_RE = /(?<![\p{L}\p{N}_])([0-9a-fA-F]{64})(?![\p{L}\p{N}_])/gu;

const ANY_H2_LINE = /^##[ \t]+(.+?)[ \t]*$/su;
const REVIEW_HISTORY_LINE = /^##[ \t]+Review History[ \t]*$/su;
const VERDICT_LINE =
  /^[ \t]*(?:(\*\*)VERDICT:[ \t]*(ACCEPT WITH CHANGES|ACCEPT|REJECT)\1|VERDICT:[ \t]*(ACCEPT WITH CHANGES|ACCEPT|REJECT))[ \t]*$/su;
const ANY_VERDICT_LINE = /^[ \t]*(?:\*\*)?VERDICT:/iu;
const FENCE_OPEN_RE = /^[ \t]*(?:(`{3,})[^`]*$|(~{3,}).*$)/u;
const PROPOSAL_SHA_LINE_RE = pyIgnoreCaseLineRe(
  "^[ \\t]*PROPOSAL_SHA256:[ \\t]*([0-9a-f]{64})[ \\t]*$",
);
const PRIOR_PROPOSAL_SHA_LINE_RE = pyIgnoreCaseLineRe(
  "^[ \\t]*PRIOR_PROPOSAL_SHA256:[ \\t]*([0-9a-f]{64})[ \\t]*$",
);
const PROPOSAL_PATH_LINE_RE = pyIgnoreCaseLineRe("^[ \\t]*PROPOSAL_PATH:[ \\t]*(.+?)[ \\t]*$");

export const FACTUAL_SCHEMA_SECTIONS = [
  "Observed facts & file paths",
  "Exact change",
  "Rejected alternatives",
  "Not covered",
  "Undo / cost",
] as const;

const HEADING_LINES: Record<string, RegExp> = {
  Summary: pyIgnoreCaseLineRe("^##[ \\t]+Summary[ \\t]*$"),
  "In my own words": pyIgnoreCaseLineRe("^##[ \\t]+In my own words[ \\t]*$"),
  "Split positions": pyIgnoreCaseLineRe("^##[ \\t]+Split positions[ \\t]*$"),
  "Premise check": pyIgnoreCaseLineRe("^##[ \\t]+Premise check[ \\t]*$"),
  "Observed facts & file paths": pyIgnoreCaseLineRe(
    "^##[ \\t]+Observed facts & file paths[ \\t]*$",
  ),
  "Exact change": pyIgnoreCaseLineRe("^##[ \\t]+Exact change[ \\t]*$"),
  "Rejected alternatives": pyIgnoreCaseLineRe("^##[ \\t]+Rejected alternatives[ \\t]*$"),
  "Not covered": pyIgnoreCaseLineRe("^##[ \\t]+Not covered[ \\t]*$"),
  "Undo / cost": pyIgnoreCaseLineRe("^##[ \\t]+Undo \\/ cost[ \\t]*$"),
};
const SUMMARY_LABELS = ["You want", "Changes", "Decision"] as const;
const PREMISE_LABELS = ["Assumed", "Alternative", "Why stay/pivot"] as const;
const LABEL_LINES: Record<
  (typeof SUMMARY_LABELS)[number] | (typeof PREMISE_LABELS)[number],
  RegExp
> = {
  "You want": pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?You want:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
  Changes: pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?Changes:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
  Decision: pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?Decision:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
  Assumed: pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?Assumed:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
  Alternative: pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?Alternative:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
  "Why stay/pivot": pyIgnoreCaseLineRe(
    "^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*)?Why stay\\/pivot:(?:\\*\\*)?[ \\t]*(.+?)[ \\t]*$",
  ),
};

/** Exact compiled production regexes used at runtime, exported for direct differential parity tests. */
export const PROPOSAL_GATE_PATTERNS = {
  SHA64_RE,
  PROPOSAL_SHA_LINE_RE,
  PRIOR_PROPOSAL_SHA_LINE_RE,
  PROPOSAL_PATH_LINE_RE,
  REVIEW_HISTORY_LINE,
  ANY_H2_LINE,
  VERDICT_LINE,
  HEADING_LINES,
  LABEL_LINES,
} as const;
const SUMMARY_FORM =
  "`## Summary` with `You want:` (the user's goal and the problem behind it, in your own words, not what " +
  "you did), `Changes:` and `Decision:`";
const PREMISE_FORM =
  "`## Premise check` with `Assumed:`, `Alternative:`, and `Why stay/pivot:` " +
  `(each >= ${MIN_RECAP_CHARS} non-space chars)`;
const FACTUAL_SCHEMA_FORM = FACTUAL_SCHEMA_SECTIONS.map((heading) => `\`## ${heading}\``).join(
  ", ",
);

const ASCII_TRIM_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const ISO_UTC_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(?:([Zz])|([+-])([0-9]{2}):([0-9]{2}))$/;
const MIN_UTC_MICROS = -62_135_596_800_000_000n;
const MAX_UTC_MICROS = 253_402_300_799_999_999n;

const RUNNING_STATUSES = new Set(["running", "starting", "queued", "preparing", "waiting"]);
const ABORTED_STATUSES = new Set(["failed", "cancelled", "interrupted", "rolled_back"]);

const cmpAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface LineMatch {
  readonly start: number;
  readonly end: number;
  readonly match: RegExpExecArray;
}

/** Python `re.MULTILINE` over one regex whose match cannot cross a "\n": each line on its own. */
function* lineMatches(text: string, line: RegExp, from = 0): Generator<LineMatch> {
  let start = from;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const match = line.exec(text.slice(start, end));
    if (match !== null) yield { start, end, match };
    if (newline === -1) return;
    start = newline + 1;
  }
}

const firstLine = (text: string, line: RegExp) => {
  for (const found of lineMatches(text, line)) return found;
  return undefined;
};

const NO_DECISION_RE = new RegExp(`^[${PY_SPACE}*_\`]*none(?![a-z0-9])`, "iu");

export function hasNoOwnerDecision(summary: string): boolean {
  const match = firstLine(summary, LABEL_LINES.Decision);
  return match !== undefined && NO_DECISION_RE.test(match.match[1]!);
}

const codePoints = (text: string) => [...text].length;

function trimAsciiWs(raw: string): string {
  return raw.replace(ASCII_TRIM_RE, "");
}

const PY_NON_PRINTABLE = /[\p{C}\p{Z}]/u;

// Exact Unicode full-casefold overrides where Python `str.casefold()` differs from single-char JS
// `toLowerCase()` (excluding Cherokee 0x13a0..0x13fd and 0xab70..0xabbf handled arithmetically).
const CASEFOLD_OVERRIDES_RAW =
  "b5:3bc;df:73,73;149:2bc,6e;17f:73;1f0:6a,30c;345:3b9;390:3b9,308,301;3b0:3c5,308,301;" +
  "3c2:3c3;3d0:3b2;3d1:3b8;3d5:3c6;3d6:3c0;3f0:3ba;3f1:3c1;3f5:3b5;587:565,582;" +
  "1c80:432;1c81:434;1c82:43e;1c83:441;1c84:442;1c85:442;1c86:44a;1c87:463;1c88:a64b;" +
  "1e96:68,331;1e97:74,308;1e98:77,30a;1e99:79,30a;1e9a:61,2be;1e9b:1e61;1e9e:73,73;" +
  "1f50:3c5,313;1f52:3c5,313,300;1f54:3c5,313,301;1f56:3c5,313,342;" +
  "1f80:1f00,3b9;1f81:1f01,3b9;1f82:1f02,3b9;1f83:1f03,3b9;1f84:1f04,3b9;1f85:1f05,3b9;1f86:1f06,3b9;1f87:1f07,3b9;" +
  "1f88:1f00,3b9;1f89:1f01,3b9;1f8a:1f02,3b9;1f8b:1f03,3b9;1f8c:1f04,3b9;1f8d:1f05,3b9;1f8e:1f06,3b9;1f8f:1f07,3b9;" +
  "1f90:1f20,3b9;1f91:1f21,3b9;1f92:1f22,3b9;1f93:1f23,3b9;1f94:1f24,3b9;1f95:1f25,3b9;1f96:1f26,3b9;1f97:1f27,3b9;" +
  "1f98:1f20,3b9;1f99:1f21,3b9;1f9a:1f22,3b9;1f9b:1f23,3b9;1f9c:1f24,3b9;1f9d:1f25,3b9;1f9e:1f26,3b9;1f9f:1f27,3b9;" +
  "1fa0:1f60,3b9;1fa1:1f61,3b9;1fa2:1f62,3b9;1fa3:1f63,3b9;1fa4:1f64,3b9;1fa5:1f65,3b9;1fa6:1f66,3b9;1fa7:1f67,3b9;" +
  "1fa8:1f60,3b9;1fa9:1f61,3b9;1faa:1f62,3b9;1fab:1f63,3b9;1fac:1f64,3b9;1fad:1f65,3b9;1fae:1f66,3b9;1faf:1f67,3b9;" +
  "1fb2:1f70,3b9;1fb3:3b1,3b9;1fb4:3ac,3b9;1fb6:3b1,342;1fb7:3b1,342,3b9;1fbc:3b1,3b9;1fbe:3b9;" +
  "1fc2:1f74,3b9;1fc3:3b7,3b9;1fc4:3ae,3b9;1fc6:3b7,342;1fc7:3b7,342,3b9;1fcc:3b7,3b9;" +
  "1fd2:3b9,308,300;1fd3:3b9,308,301;1fd6:3b9,342;1fd7:3b9,308,342;" +
  "1fe2:3c5,308,300;1fe3:3c5,308,301;1fe4:3c1,313;1fe6:3c5,342;1fe7:3c5,308,342;" +
  "1ff2:1f7c,3b9;1ff3:3c9,3b9;1ff4:3ce,3b9;1ff6:3c9,342;1ff7:3c9,342,3b9;1ffc:3c9,3b9;" +
  "fb00:66,66;fb01:66,69;fb02:66,6c;fb03:66,66,69;fb04:66,66,6c;fb05:73,74;fb06:73,74;" +
  "fb13:574,576;fb14:574,565;fb15:574,56b;fb16:57e,576;fb17:574,56d";

const CASEFOLD_OVERRIDES: ReadonlyMap<number, string> = new Map(
  CASEFOLD_OVERRIDES_RAW.split(";").map((entry) => {
    const [cpHex, outHexes] = entry.split(":");
    const mapped = String.fromCodePoint(...outHexes!.split(",").map((h) => Number.parseInt(h, 16)));
    return [Number.parseInt(cpHex!, 16), mapped] as const;
  }),
);

/** Exact Unicode full casefold matching Python `str.casefold()` across all scalar values. */
export function pyCasefold(value: string): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x41 && cp <= 0x5a) {
      out += String.fromCharCode(cp + 32);
    } else if (cp < 0x80) {
      out += ch;
    } else if (cp >= 0x13a0 && cp <= 0x13f5) {
      out += ch;
    } else if (cp >= 0x13f8 && cp <= 0x13fd) {
      out += String.fromCodePoint(cp - 8);
    } else if (cp >= 0xab70 && cp <= 0xabbf) {
      out += String.fromCodePoint(cp - 0x97d0);
    } else {
      out += CASEFOLD_OVERRIDES.get(cp) ?? ch.toLowerCase();
    }
  }
  return out;
}

/** Exact Python `repr(str)` matching CPython `unicode_repr` for printable/non-printable Unicode. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (cp === 0x09) out += "\\t";
    else if (cp === 0x0a) out += "\\n";
    else if (cp === 0x0d) out += "\\r";
    else if (cp === 0x20 || !PY_NON_PRINTABLE.test(ch)) out += ch;
    else if (cp < 0x100) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp < 0x10000) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += `\\U${cp.toString(16).padStart(8, "0")}`;
  }
  return `${out}${quote}`;
}

/** Strict UTF-8 decoding; leading UTF-8 BOMs are stripped by `normalizeText` to match `utf-8-sig` + `lstrip("\ufeff")`. */
export function decodeDraftBytes(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export const normalizeText = (raw: string) =>
  raw
    .replace(/^\ufeff+/u, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");

export function stripCodeFences(text: string): string {
  const norm = normalizeText(text);
  const out: Array<string> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of norm.split("\n")) {
    if (fenceChar === null) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m !== null) {
        const token = m[1] ?? m[2]!;
        fenceChar = token[0] as "`" | "~";
        fenceLen = token.length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`, "u");
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

const EXTENDED_UNC_PREFIX_RE = /^\\\\\?\\[uU][nN][cC]\\$/u;

/** Direct TypeScript port of CPython 3.15 `ntpath.splitroot` (UTF-16 units matching Windows `wchar_t`). */
export function pyNtSplitroot(rawPath: string): readonly [string, string, string] {
  const sep = "\\";
  const normp = rawPath.replaceAll("/", sep);
  if (normp.slice(0, 1) === sep) {
    if (normp.slice(1, 2) === sep) {
      const start = EXTENDED_UNC_PREFIX_RE.test(normp.slice(0, 8)) ? 8 : 2;
      const index = normp.indexOf(sep, start);
      if (index === -1) return [rawPath, "", ""];
      const index2 = normp.indexOf(sep, index + 1);
      if (index2 === -1) return [rawPath, "", ""];
      return [
        rawPath.slice(0, index2),
        rawPath.slice(index2, index2 + 1),
        rawPath.slice(index2 + 1),
      ];
    }
    return ["", rawPath.slice(0, 1), rawPath.slice(1)];
  }
  if (normp.slice(1, 2) === ":") {
    if (normp.slice(2, 3) === sep) {
      return [rawPath.slice(0, 2), rawPath.slice(2, 3), rawPath.slice(3)];
    }
    return [rawPath.slice(0, 2), "", rawPath.slice(2)];
  }
  return ["", "", rawPath];
}

/** Direct TypeScript port of CPython 3.15 `ntpath.normpath` / `nt._path_normpath`. */
export function pyNtNormpath(rawPath: string): string {
  const sep = "\\";
  const path = rawPath.replaceAll("/", sep);
  const [drive, root, tail] = pyNtSplitroot(path);
  const prefix = `${drive}${root}`;
  const comps = tail.split(sep);
  let i = 0;
  while (i < comps.length) {
    const comp = comps[i]!;
    if (comp.length === 0 || comp === ".") {
      comps.splice(i, 1);
    } else if (comp === "..") {
      if (i > 0 && comps[i - 1] !== "..") {
        comps.splice(i - 1, 2);
        i -= 1;
      } else if (i === 0 && root.length > 0) {
        comps.splice(i, 1);
      } else {
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  if (prefix.length === 0 && comps.length === 0) {
    comps.push(".");
  }
  return `${prefix}${comps.join(sep)}`;
}

export function canonicalPathKey(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = String(rawPath).replace(PY_TRIM_RE, "").replace(QUOTE_TRIM_RE, "");
  if (!cleaned) return null;
  return pyCasefold(pyNtNormpath(cleaned).replaceAll("\\", "/"));
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Proleptic Gregorian days since 1970-01-01 (Howard Hinnant civil-from-days inverse), no `Date`. */
function daysFromCivil(year: number, month: number, day: number): number {
  const yr = month <= 2 ? year - 1 : year;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

export function parseIsoUtcMicros(raw: string | null | undefined): bigint | null {
  if (typeof raw !== "string") return null;
  const text = trimAsciiWs(raw);
  const m = ISO_UTC_RE.exec(text);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month]!;
  if (day < 1 || day > maxDay) return null;

  const dayStartMicros = BigInt(daysFromCivil(year, month, day)) * 86_400_000_000n;
  const fracRaw = m[7] ?? "";
  const micros = BigInt(fracRaw.slice(0, 6).padEnd(6, "0"));
  const todMicros = BigInt(hour * 3600 + minute * 60 + second) * 1_000_000n + micros;

  let offsetMicros = 0n;
  if (!m[8]) {
    const sign = m[9] === "-" ? -1n : 1n;
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) return null;
    offsetMicros = sign * BigInt(offH * 3600 + offM * 60) * 1_000_000n;
  }
  const utcMicros = dayStartMicros + todMicros - offsetMicros;
  if (utcMicros < MIN_UTC_MICROS || utcMicros > MAX_UTC_MICROS) return null;
  return utcMicros;
}

export function abortMaxTsMicros(record: ReviewRecord): bigint | null {
  let maxUs: bigint | null = null;
  for (const raw of [record.createdAt, record.requestedAt, record.completedAt]) {
    if (raw === null || raw === undefined || (typeof raw === "string" && trimAsciiWs(raw) === "")) {
      continue;
    }
    const us = parseIsoUtcMicros(raw);
    if (us === null) return null;
    if (maxUs === null || us > maxUs) maxUs = us;
  }
  return maxUs;
}

export function completedDoneTsMicros(record: ReviewRecord): bigint | null {
  for (const raw of [record.completedAt, record.requestedAt, record.createdAt]) {
    if (raw === null || raw === undefined || (typeof raw === "string" && trimAsciiWs(raw) === "")) {
      continue;
    }
    return parseIsoUtcMicros(raw);
  }
  return null;
}

export function splitHashedBody(text: string): {
  readonly body: string;
  readonly error: "HEADING_AFTER_REVIEW_HISTORY" | null;
} {
  const norm = normalizeText(text);
  const heading = firstLine(norm, REVIEW_HISTORY_LINE);
  if (heading === undefined) return { body: norm, error: null };
  const body = norm.slice(0, heading.start);
  const tail = norm.slice(heading.end);
  return firstLine(tail, ANY_H2_LINE) === undefined
    ? { body, error: null }
    : { body, error: "HEADING_AFTER_REVIEW_HISTORY" };
}

export function extractSection(body: string, heading: keyof typeof HEADING_LINES): string | null {
  const found = firstLine(body, HEADING_LINES[heading]!);
  if (found === undefined) return null;
  const rest = body.slice(found.end);
  const next = firstLine(rest, ANY_H2_LINE);
  return next === undefined ? rest : rest.slice(0, next.start);
}

function validateLabelledLines(
  sectionText: string,
  labels: ReadonlyArray<keyof typeof LABEL_LINES>,
): Array<string> {
  const missing: Array<string> = [];
  for (const label of labels) {
    const found = firstLine(sectionText, LABEL_LINES[label]);
    if (found === undefined) {
      missing.push(`${label}: (missing)`);
      continue;
    }
    const value = (found.match[1] ?? "").replace(PY_RECAP_STRIP, "");
    if (codePoints(value) < MIN_RECAP_CHARS) {
      missing.push(`${label}: (too short, need >= ${MIN_RECAP_CHARS} non-space chars)`);
    }
  }
  return missing;
}

export function validateSummary(body: string): {
  readonly ok: boolean;
  readonly message: string | null;
} {
  const section = extractSection(body, "Summary");
  if (section === null) {
    const old =
      extractSection(body, "In my own words") === null
        ? ""
        : " (`## In my own words` is the old form)";
    return { ok: false, message: `Missing ${SUMMARY_FORM} above \`## Review History\`${old}.` };
  }
  const missing = validateLabelledLines(section, SUMMARY_LABELS);
  if (missing.length > 0) {
    return {
      ok: false,
      message: `Incomplete \`## Summary\`: ${missing.join(", ")}. Needs ${SUMMARY_FORM}.`,
    };
  }
  return { ok: true, message: null };
}

export function validateFactualSchema(body: string): {
  readonly ok: boolean;
  readonly message: string | null;
} {
  const missing: Array<string> = [];
  for (const heading of FACTUAL_SCHEMA_SECTIONS) {
    const section = extractSection(body, heading);
    if (section === null) {
      missing.push(`\`## ${heading}\` (missing)`);
      continue;
    }
    const value = section.replace(PY_FACTUAL_STRIP, "");
    if (codePoints(value) < MIN_RECAP_CHARS) {
      missing.push(`\`## ${heading}\` (too short, need >= ${MIN_RECAP_CHARS} content chars)`);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      message: `Missing or incomplete factual sections: ${missing.join(", ")}. Required above \`## Review History\`: ${FACTUAL_SCHEMA_FORM}.`,
    };
  }
  return { ok: true, message: null };
}

export function validatePremiseCheckBody(body: string): {
  readonly ok: boolean;
  readonly message: string | null;
} {
  const section = extractSection(body, "Premise check");
  if (section === null) {
    return { ok: false, message: `Missing ${PREMISE_FORM} above \`## Review History\`.` };
  }
  const missing = validateLabelledLines(section, PREMISE_LABELS);
  if (missing.length > 0) {
    return {
      ok: false,
      message: `Incomplete \`## Premise check\`: ${missing.join(", ")}. Needs ${PREMISE_FORM}.`,
    };
  }
  return { ok: true, message: null };
}

export const sha256Hex = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

export const canonicalSha256 = (body: string) =>
  NodeCrypto.createHash("sha256")
    .update(Buffer.from(`${body.replace(/\n+$/u, "")}\n`, "utf8"))
    .digest("hex");

const OPENAI_O_SERIES_RE = /^o[134](?:$|[-._])/u;
const CLAUDE_SLUG_RE = /(?:^|\.)claude(?:$|[-._])/u;

function familyFromSlug(slug: string): Family | null {
  if (slug.startsWith("claude") || CLAUDE_SLUG_RE.test(slug)) return "claude";
  if (slug.startsWith("gpt-") || OPENAI_O_SERIES_RE.test(slug) || slug.includes("codex")) {
    return "codex";
  }
  if (slug.startsWith("gemini")) return "gemini";
  return null;
}

export function familyOf(
  provider: string | null | undefined,
  providerInstanceId: string | null | undefined,
  model: string | null | undefined,
): Family | null {
  const raw = (model ?? "").trim().toLowerCase();
  const tail = raw.split("/").at(-1) ?? "";
  const colonIdx = tail.indexOf(":");
  const primarySlug = colonIdx === -1 ? tail : tail.slice(0, colonIdx);
  const byPrimary = familyFromSlug(primarySlug);
  if (byPrimary !== null) return byPrimary;
  if (colonIdx !== -1) {
    const byTrailing = familyFromSlug(tail.slice(tail.lastIndexOf(":") + 1));
    if (byTrailing !== null) return byTrailing;
  }
  const prefix = raw.includes("/") ? raw.slice(0, raw.lastIndexOf("/")) : "";
  if (prefix.includes("anthropic") || prefix.includes("claude")) return "claude";
  if (prefix.includes("openai") || prefix.includes("codex")) return "codex";
  if (prefix.includes("google") || prefix.includes("gemini")) return "gemini";
  for (const rawProv of [providerInstanceId, provider]) {
    const s = (rawProv ?? "").trim().toLowerCase();
    if (s.includes("claude") || s.includes("anthropic")) return "claude";
    if (s.includes("codex") || s.includes("openai")) return "codex";
    if (s.includes("antigravity") || s.includes("gemini") || s.includes("google")) return "gemini";
  }
  return null;
}

const AUTHOR_ALIASES: ReadonlyArray<readonly [RegExp, Family]> = [
  [/(?:^|[^a-z])(?:opus|sonnet|haiku|fable)(?![a-z])/u, "claude"],
  [/chatgpt/u, "codex"],
  [/gemma/u, "gemini"],
];
/** Names that do not say which model runs. */
const OPAQUE_MODEL_RE = /^(?:auto|unknown)?$|^orchestrator(?![a-z])|(?:^|[-_])default$/u;
const modelTail = (model: string | null) =>
  (model ?? "").trim().toLowerCase().split("/").at(-1) ?? "";
const isOpaque = (tail: string) => tail.split(":").some((part) => OPAQUE_MODEL_RE.test(part));

export const UNNAMED_AUTHOR =
  "JeonGu cannot tell which model this thread runs on. Select a named model for it, then start a new review.";

export type ModelRef = Pick<ReviewRun, "provider" | "providerInstanceId" | "model">;

/** `null` when the name could hide any model, so its own family might end up reviewing it. */
export function authorFamilyOf({
  provider,
  providerInstanceId,
  model,
}: ModelRef): AuthorFamily | null {
  const tail = modelTail(model);
  return (
    familyOf(null, null, model) ??
    AUTHOR_ALIASES.find(([pattern]) => pattern.test(tail))?.[1] ??
    familyOf(provider, providerInstanceId, null) ??
    (isOpaque(tail) ? null : "other")
  );
}

/** Whether `reviewer` comes from one of the three families, and not from the author's. */
export function canCrossReview(author: ModelRef, reviewer: ModelRef) {
  const from = authorFamilyOf(author);
  const to = familyOf(reviewer.provider, reviewer.providerInstanceId, reviewer.model);
  if (from === null || to === null || from === to) return false;
  const tail = modelTail(author.model);
  return isOpaque(tail) || tail !== modelTail(reviewer.model);
}

/** The final standalone `VERDICT:` line must strictly match; earlier verdicts never override a malformed final one. */
export function parseVerdict(assistantText: string | null | undefined): Verdict | null {
  if (!assistantText) return null;
  const cleaned = stripCodeFences(assistantText);
  let last: string | undefined;
  for (const f of lineMatches(cleaned, ANY_VERDICT_LINE)) last = cleaned.slice(f.start, f.end);
  const strict = last === undefined ? null : VERDICT_LINE.exec(last);
  const verdict = strict?.[2] ?? strict?.[3];
  return verdict === undefined ? null : (verdict.toUpperCase() as Verdict);
}

type WhereItWorks = NonNullable<OrchestrationV2ProposalGateStatus["whereItWorks"]>;

const WHERE_IT_WORKS_LINE =
  /^WHERE_IT_WORKS:[ \t]*(BUILT IN|ONLY WHERE SET UP|NOTHING AUTOMATIC)[ \t]*\|(.+)$/su;
const WHERE_IT_WORKS_SCOPES = {
  "BUILT IN": "built_in",
  "ONLY WHERE SET UP": "only_where_set_up",
  "NOTHING AUTOMATIC": "nothing_automatic",
} as const;
const WHERE_IT_WORKS_MAX_CHARS = 500;

/** The answer opening the latest of these accepted reviews. `proposal_gate.py` does not read it. */
function whereItWorksOf(accepted: ReadonlyArray<ReviewRecord>): WhereItWorks {
  const latest = accepted.reduce((best, record) =>
    (completedDoneTsMicros(record) ?? 0n) >= (completedDoneTsMicros(best) ?? 0n) ? record : best,
  );
  const reviewerModel = latest.executedModel ?? latest.model;
  const [line = ""] = normalizeText(latest.assistantText).trimStart().split("\n", 1);
  const match = WHERE_IT_WORKS_LINE.exec(line);
  const summary = [...(match?.[2]?.trim() ?? "")].slice(0, WHERE_IT_WORKS_MAX_CHARS).join("");
  if (match === null || summary === "") {
    return { status: "missing", ...(reviewerModel === null ? {} : { reviewerModel }) };
  }
  return {
    status: "reported",
    scope: WHERE_IT_WORKS_SCOPES[match[1] as keyof typeof WHERE_IT_WORKS_SCOPES],
    summary,
    reviewerModel: reviewerModel ?? latest.provider ?? "unknown model",
  };
}

export interface ReviewRun {
  readonly runId: string;
  readonly provider: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly executedModel?: string | null;
  readonly requestedAt: string | null;
  readonly completedAt: string | null;
}

export interface ReviewRecord extends ReviewRun {
  readonly threadId: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly createdAt: string;
  readonly parentThreadId: string | null;
  readonly parentRun: ReviewRun | null;
  readonly status: string;
  readonly userText?: string | undefined;
  readonly assistantText: string;
  /**
   * Whether the review's task still has work `open`, or `failed` or was cancelled after the reviewer
   * answered, with no answer since. `t3_registry` does not read this, so the Python gate can pass a
   * review this one holds.
   */
  readonly childWork?: "open" | "failed";
}

/** Python truthiness for the JSON values the registry reads. */
const truthy = (value: unknown) =>
  value !== null &&
  value !== undefined &&
  value !== false &&
  value !== 0 &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0) &&
  !(typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
const or = (...values: ReadonlyArray<unknown>) => values.find(truthy) ?? values.at(-1);
const asText = (value: unknown): string | null =>
  value === null || value === undefined ? null : typeof value === "string" ? value : String(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const parseJson = (json: unknown): Record<string, unknown> => {
  const text = truthy(json) ? String(json) : "{}";
  const value: unknown = JSON.parse(text);
  return isRecord(value) ? value : {};
};
const modelOf = (payload: Record<string, unknown>) =>
  isRecord(payload.modelSelection) ? asText(payload.modelSelection.model) : null;

type Row = Record<string, unknown>;
const query = (sql: SqlClient.SqlClient, text: string, params: ReadonlyArray<unknown>) =>
  sql.unsafe<Row>(text, params as Array<unknown>).pipe(
    Effect.map((rows) => rows as ReadonlyArray<Row>),
    NodeSqliteClient.readOnly,
  );

const joinUserText = (rows: ReadonlyArray<Row>) =>
  rows
    .map((row) => row.text)
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n");

const isDbError = Schema.is(ProposalGateDbError);
const toDbError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchDefect((cause) => Effect.fail(new ProposalGateDbError({ cause }))),
    Effect.mapError((cause) => (isDbError(cause) ? cause : new ProposalGateDbError({ cause }))),
  );

/** One delegated child's review record, read as `t3_registry.review_children_matching` reads it. */
const reviewRecordFor = Effect.fn("ProposalGate.reviewRecordFor")(function* (
  sql: SqlClient.SqlClient,
  childId: string,
  tables: ReadonlySet<string>,
) {
  const [thread] = yield* query(
    sql,
    `
                SELECT thread_id, project_id, payload_json
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ?
            `,
    [childId],
  );
  if (thread === undefined) return undefined;
  const tpayload = parseJson(thread.payload_json);
  const lineage = isRecord(tpayload.lineage) ? tpayload.lineage : {};
  const parentThreadId = asText(or(lineage.parentThreadId, tpayload.parentThreadId));
  const childCreated = asText(or(tpayload.createdAt, "")) ?? "";
  const runs = yield* query(
    sql,
    `
                SELECT run_id, status, payload_json
                FROM orchestration_v2_projection_runs
                WHERE thread_id = ?
                ORDER BY ordinal ASC
            `,
    [childId],
  );
  if (runs.length === 0) return undefined;
  const userRows = yield* query(
    sql,
    `
                SELECT json_extract(payload_json, '$.text') AS text
                FROM orchestration_v2_projection_messages
                WHERE thread_id = ? AND role = 'user'
                ORDER BY created_at ASC, message_id ASC
            `,
    [childId],
  );
  const userText = joinUserText(userRows);
  const isServerBrief = SERVER_BRIEF_HEADER_RE.test(normalizeText(userText));
  let run = isServerBrief ? runs[0]! : runs.at(-1)!;
  let rpayload = parseJson(run.payload_json);
  // A follow-up run has its own task, which neither holds nor repairs the review decided before it.
  const followUpTasks = new Set<string | null>();
  for (const next of isServerBrief ? runs.slice(1) : []) {
    const payload = parseJson(next.payload_json);
    const continued = String(run.run_id);
    if (
      asText(payload.restartContinuationOfRunId) === continued ||
      asText(payload.usageLimitContinuationOfRunId) === continued
    ) {
      run = next;
      rpayload = payload;
    } else {
      followUpTasks.add(asText(payload.delegatedTaskId));
    }
  }
  const rprov = asText(or(rpayload.providerInstanceId, rpayload.provider));
  const [assistant] = yield* query(
    sql,
    `
                SELECT json_extract(payload_json, '$.text') AS text
                FROM orchestration_v2_projection_messages
                WHERE thread_id = ? AND run_id = ? AND role = 'assistant'
                ORDER BY created_at DESC, message_id DESC LIMIT 1
            `,
    [childId, run.run_id],
  );
  let parentRun: ReviewRun | null = null;
  if (truthy(parentThreadId)) {
    let [prow] = yield* query(
      sql,
      `
                    SELECT run_id, payload_json
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ? AND COALESCE(json_extract(payload_json, '$.requestedAt'), '') <= ?
                    ORDER BY COALESCE(json_extract(payload_json, '$.requestedAt'), '') DESC, ordinal DESC LIMIT 1
                `,
      [parentThreadId, childCreated || "9999"],
    );
    if (prow === undefined) {
      [prow] = yield* query(
        sql,
        `
                        SELECT run_id, payload_json
                        FROM orchestration_v2_projection_runs
                        WHERE thread_id = ?
                        ORDER BY ordinal ASC LIMIT 1
                    `,
        [parentThreadId],
      );
    }
    if (prow !== undefined) {
      const ppayload = parseJson(prow.payload_json);
      const pprov = asText(or(ppayload.providerInstanceId, ppayload.provider));
      parentRun = {
        runId: String(prow.run_id),
        provider: pprov,
        providerInstanceId: pprov,
        model: modelOf(ppayload),
        requestedAt: asText(ppayload.requestedAt),
        completedAt: asText(ppayload.completedAt),
      };
    }
  }
  const tasks =
    truthy(parentThreadId) && tables.has("orchestration_v2_projection_subagents")
      ? (yield* query(
          sql,
          `SELECT subagent_id, status, started_at, completed_at
           FROM orchestration_v2_projection_subagents
           WHERE thread_id = ? AND child_thread_id = ? AND origin = 'app_owned'
           ORDER BY rowid DESC`,
          [parentThreadId, childId],
        )).filter((task) => !followUpTasks.has(asText(task.subagent_id)))
      : [];
  // Any task of this child may still change what it reported. Only a task that began after another
  // one failed or was cancelled, and completed, can make up for it.
  const childWork = tasks.some((task) => RUNNING_STATUSES.has(String(task.status)))
    ? ("open" as const)
    : tasks.some(
          (task, index) =>
            ABORTED_STATUSES.has(String(task.status)) &&
            !tasks
              .slice(0, index)
              .some(
                (later) =>
                  later.status === "completed" &&
                  (asText(later.started_at) ?? "") > (asText(task.completed_at) ?? "9999"),
              ),
        )
      ? ("failed" as const)
      : undefined;
  let executedModel: string | null = asText(rpayload.executedModel);
  if (tables.has("orchestration_v2_projection_provider_turns")) {
    const activeAttemptId = asText(rpayload.activeAttemptId);
    const turnRows = yield* query(
      sql,
      `SELECT
         json_extract(payload_json, '$.model') AS model,
         json_extract(payload_json, '$.runAttemptId') AS run_attempt_id
       FROM orchestration_v2_projection_provider_turns
       WHERE thread_id = ?
       ORDER BY COALESCE(json_extract(payload_json, '$.ordinal'), rowid) DESC`,
      [childId],
    );
    // The newest turn can belong to a later follow-up run.
    const matchedRow =
      turnRows.find(
        (row) => activeAttemptId !== null && asText(row.run_attempt_id) === activeAttemptId,
      ) ?? (run === runs.at(-1) ? turnRows[0] : undefined);
    executedModel = asText(matchedRow?.model) ?? executedModel;
  }
  const record: ReviewRecord = {
    threadId: childId,
    projectId: asText(thread.project_id),
    title: asText(or(tpayload.title, "")) ?? "",
    createdAt: childCreated,
    parentThreadId,
    parentRun,
    runId: String(run.run_id),
    status: asText(or(run.status, "")) ?? "",
    provider: rprov,
    providerInstanceId: rprov,
    model: modelOf(rpayload),
    ...(executedModel === null ? {} : { executedModel }),
    requestedAt: asText(rpayload.requestedAt),
    completedAt: asText(rpayload.completedAt),
    userText,
    assistantText: assistant === undefined ? "" : (asText(or(assistant.text, "")) ?? ""),
    ...(childWork === undefined ? {} : { childWork }),
  };
  return record;
});

const reviewRecordsFor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  childIds: ReadonlyArray<string>,
) {
  if (childIds.length === 0) return [];
  const tables = new Set(
    (yield* query(
      sql,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('orchestration_v2_projection_provider_turns', 'orchestration_v2_projection_subagents')`,
      [],
    )).map((row) => String(row.name)),
  );
  const records: Array<ReviewRecord> = [];
  for (const childId of childIds) {
    const record = yield* reviewRecordFor(sql, childId, tables);
    if (record !== undefined) records.push(record);
  }
  return records;
});

/**
 * The records of `t3_registry.review_children_matching` that belong to the draft's lineage. The
 * gate reads no others, so the rest of the review history is matched on its briefs alone.
 */
export const sqlReviewLookup =
  (sql: SqlClient.SqlClient): ReviewLookup =>
  (draft) =>
    toDbError(reviewChildrenForDraft(sql, draft));

const reviewChildrenForDraft = Effect.fn("ProposalGate.reviewChildrenForDraft")(function* (
  sql: SqlClient.SqlClient,
  { sha256, canonPath, priorSha256, includePathLineage }: ReviewedDraft,
) {
  // CROSS JOIN fixes the join order: left to choose, SQLite walks every stored message to skip a sort.
  const rows = yield* query(
    sql,
    `
      WITH reviews AS (
        SELECT t.thread_id, t.project_id
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND (t.thread_id LIKE 'thread:delegated-task:%'
               OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent')
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages b
                      WHERE b.thread_id = t.thread_id AND b.role = 'user'
                        AND instr(COALESCE(json_extract(b.payload_json, '$.text'), ''), ?) > 0)
      )
      SELECT reviews.thread_id AS thread_id, reviews.project_id AS project_id,
             json_extract(m.payload_json, '$.text') AS text
      FROM reviews
      CROSS JOIN orchestration_v2_projection_messages m ON m.thread_id = reviews.thread_id
      WHERE m.role = 'user'
      ORDER BY m.thread_id ASC, m.created_at ASC, m.message_id ASC
    `,
    ["PROPOSAL_SHA256: "],
  );
  const briefs = [...Map.groupBy(rows, (row) => String(row.thread_id))].map(
    ([threadId, messages]) => ({
      threadId,
      projectId: asText(messages[0]!.project_id),
      userText: joinUserText(messages),
    }),
  );
  const lineage = proposalLineageRecords(
    briefs,
    sha256,
    canonPath,
    priorSha256 ?? null,
    includePathLineage,
  );
  return yield* reviewRecordsFor(
    sql,
    lineage.map((meta) => meta.rec.threadId),
  );
});

/** Badge states for a Question Dialog, in the order they win. */
export type TurnReviewState =
  | "running"
  | "missing_verdict"
  | "rejected"
  | "changes_pending"
  | "accepted"
  | "same_family_only"
  | "none"
  | "unavailable";

export interface TurnReviewStatus {
  readonly state: TurnReviewState;
  readonly families: ReadonlyArray<Family>;
  readonly reviewThreadIds: ReadonlyArray<string>;
}

const BRIEF_HASH = /PROPOSAL_SHA256: [0-9a-f]{64}/iu;

/**
 * Review status of this turn, read only from T3's records: the delegated children this thread
 * started since its owner's latest typed message whose brief carries a `PROPOSAL_SHA256:` line.
 * Nothing the agent writes into a dialog is read, so typed claims or hashes cannot raise it.
 */
export const turnReviewStatus = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<TurnReviewStatus> =>
  toDbError(turnReviewRecords(sql, threadId)).pipe(
    Effect.map(turnStatusFromRecords),
    Effect.orElseSucceed((): TurnReviewStatus => ({
      state: "unavailable",
      families: [],
      reviewThreadIds: [],
    })),
  );

const turnReviewRecords = Effect.fn("ProposalGate.turnReviewRecords")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const [boundary] = yield* query(
    sql,
    `
      SELECT created_at FROM orchestration_v2_projection_messages
      WHERE thread_id = ? AND role = 'user'
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
        AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      ORDER BY created_at DESC LIMIT 1
    `,
    [threadId],
  );
  const since = boundary === undefined ? "" : String(boundary.created_at);
  const children = yield* query(
    sql,
    `
      SELECT t.thread_id AS thread_id,
             (SELECT json_extract(m.payload_json, '$.text')
              FROM orchestration_v2_projection_messages m
              WHERE m.thread_id = t.thread_id AND m.role = 'user'
              ORDER BY m.created_at ASC, m.message_id ASC LIMIT 1) AS brief
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND COALESCE(json_extract(t.payload_json, '$.lineage.parentThreadId'),
                     json_extract(t.payload_json, '$.parentThreadId')) = ?
        AND COALESCE(json_extract(t.payload_json, '$.createdAt'), '') > ?
      ORDER BY COALESCE(json_extract(t.payload_json, '$.createdAt'), ''), t.thread_id
    `,
    [threadId, since],
  );
  return yield* reviewRecordsFor(
    sql,
    children
      .filter((child) => {
        const brief = String(child.brief ?? "");
        return SERVER_BRIEF_HEADER_RE.test(normalizeText(brief))
          ? extractProposalShas(brief).length > 0
          : BRIEF_HASH.test(brief);
      })
      .map((child) => String(child.thread_id)),
  );
});

const decodeStoredReviewStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ReviewStatus),
);

/**
 * A Question Dialog with its review status set by the server: the one already stored for this
 * item, else the turn's status now. Any value the incoming item carries is replaced, so neither
 * an adapter nor an agent can set it, and answering the dialog keeps the status it opened with.
 */
export const withReviewStatus = Effect.fn("ProposalGate.withReviewStatus")(function* (
  sql: SqlClient.SqlClient,
  item: OrchestrationV2TurnItem,
) {
  if (item.type !== "user_input_request") return item;
  const stored = yield* query(
    sql,
    `SELECT json_extract(payload_json, '$.reviewStatus') AS review_status
     FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?`,
    [item.id],
  ).pipe(Effect.orElseSucceed((): ReadonlyArray<Row> => []));
  const kept = Option.flatMap(Option.fromNullishOr(stored[0]?.review_status), (json) =>
    decodeStoredReviewStatus(String(json)),
  );
  if (Option.isSome(kept)) return { ...item, reviewStatus: kept.value };
  const status = yield* turnReviewStatus(sql, item.threadId);
  return {
    ...item,
    reviewStatus: {
      state: status.state,
      families: [...status.families],
      reviewThreadIds: [...status.reviewThreadIds],
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    },
  };
});

/** Opens every brief this server assembles; group 1 is the rest of its header block. */
export const SERVER_BRIEF_HEADER_RE =
  /^(?:Act as the review sub-agent for this task\.\n\n)?BRIEF_SOURCE: server-assembled\n(.*?)\n\n/su;

/** What may name the reviewed proposal: in a server-assembled brief, only the header block. */
export function reviewIdentityText(prompt: string): string {
  const norm = normalizeText(prompt);
  return SERVER_BRIEF_HEADER_RE.exec(norm)?.[1] ?? norm;
}

function extractProposalShas(userText: string): Array<string> {
  const norm = reviewIdentityText(userText);
  const shas: Array<string> = [];
  for (const found of lineMatches(norm, PROPOSAL_SHA_LINE_RE)) {
    shas.push(found.match[1]!.toLowerCase());
  }
  return shas;
}

/**
 * Classify turn review records per proposal hash so an accepted review on hash B can never
 * supersede a failed verdictless review on hash A, and unhashed records never supersede each other.
 */
export function turnStatusFromRecords(records: ReadonlyArray<ReviewRecord>): TurnReviewStatus {
  const status = (
    state: TurnReviewState,
    chosen: ReadonlyArray<ReviewRecord>,
  ): TurnReviewStatus => ({
    state,
    families: state === "accepted" ? uniqueFamilies(chosen) : [],
    reviewThreadIds: ids(chosen),
  });
  if (records.length === 0) return status("none", []);
  const groups = new Map<string, Array<ReviewRecord>>();
  records.forEach((record, index) => {
    const shas = extractProposalShas(record.userText ?? "");
    const key = shas.length > 0 ? shas.at(-1)! : `__unhashed_${index}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [record]);
    else bucket.push(record);
  });
  const cross: Array<ReviewRecord> = [];
  const running: Array<ReviewRecord> = [];
  const missingVerdict: Array<ReviewRecord> = [];
  const rejected: Array<ReviewRecord> = [];
  const changesNeeded: Array<ReviewRecord> = [];
  const acceptedCross: Array<ReviewRecord> = [];
  const acceptedSame: Array<ReviewRecord> = [];
  const modelMismatch: Array<ReviewRecord> = [];
  for (const group of groups.values()) {
    const cls = classifyRecords(group);
    cross.push(...cls.cross);
    running.push(...cls.running);
    missingVerdict.push(...cls.missingVerdict);
    rejected.push(...cls.rejected);
    changesNeeded.push(...cls.changesNeeded);
    acceptedCross.push(...cls.acceptedCross);
    acceptedSame.push(...cls.acceptedSame);
    modelMismatch.push(...cls.modelMismatch);
  }
  if (running.length > 0) return status("running", running);
  if (missingVerdict.length > 0) return status("missing_verdict", missingVerdict);
  if (rejected.length > 0) return status("rejected", rejected);
  if (changesNeeded.length > 0) return status("changes_pending", changesNeeded);
  if (acceptedCross.length > 0) return status("accepted", acceptedCross);
  if (modelMismatch.length > 0) return status("none", modelMismatch);
  if (acceptedSame.length > 0 || cross.length === 0) {
    return status("same_family_only", acceptedSame.length > 0 ? acceptedSame : records);
  }
  return status("none", []);
}

export interface Classified {
  readonly running: ReadonlyArray<ReviewRecord>;
  readonly missingVerdict: ReadonlyArray<ReviewRecord>;
  readonly completedMissingVerdict: ReadonlyArray<ReviewRecord>;
  readonly supersededAborts: ReadonlyArray<ReviewRecord>;
  readonly unretriedAborts: ReadonlyArray<ReviewRecord>;
  readonly rejected: ReadonlyArray<ReviewRecord>;
  readonly changesNeeded: ReadonlyArray<ReviewRecord>;
  readonly acceptedCross: ReadonlyArray<ReviewRecord>;
  readonly acceptedSame: ReadonlyArray<ReviewRecord>;
  readonly modelMismatch: ReadonlyArray<ReviewRecord>;
  readonly crossCompleted: ReadonlyArray<ReviewRecord>;
  readonly crossNonAccept: ReadonlyArray<ReviewRecord>;
  /** Qualifying review records (cross-family, plus fresh-context same-family when enabled). */
  readonly cross: ReadonlyArray<ReviewRecord>;
}

export const reviewerFamily = (record: ReviewRecord) =>
  familyOf(record.provider, record.providerInstanceId, record.model);

export const isCrossFamily = (record: ReviewRecord) =>
  record.parentRun !== null && canCrossReview(record.parentRun, record);

/** True for a delegated review child in a distinct thread with a known reviewer family. */
export const isFreshContextReview = (record: ReviewRecord) =>
  record.parentRun !== null &&
  record.threadId.length > 0 &&
  record.parentThreadId !== null &&
  record.threadId !== record.parentThreadId &&
  reviewerFamily(record) !== null;

const isQualifyingReview = (record: ReviewRecord, allowSameFamily: boolean) =>
  isCrossFamily(record) || (allowSameFamily && isFreshContextReview(record));

export function classifyRecords(
  records: ReadonlyArray<ReviewRecord>,
  allowSameFamily = false,
): Classified {
  const out = {
    running: [] as Array<ReviewRecord>,
    missingVerdict: [] as Array<ReviewRecord>,
    completedMissingVerdict: [] as Array<ReviewRecord>,
    supersededAborts: [] as Array<ReviewRecord>,
    unretriedAborts: [] as Array<ReviewRecord>,
    rejected: [] as Array<ReviewRecord>,
    changesNeeded: [] as Array<ReviewRecord>,
    acceptedCross: [] as Array<ReviewRecord>,
    acceptedSame: [] as Array<ReviewRecord>,
    modelMismatch: [] as Array<ReviewRecord>,
    crossCompleted: [] as Array<ReviewRecord>,
    crossNonAccept: [] as Array<ReviewRecord>,
    cross: [] as Array<ReviewRecord>,
  };
  const abortedNoVerdict: Array<ReviewRecord> = [];
  const sameNoVerdict = new Set<ReviewRecord>();
  for (const record of records) {
    const status = (record.status || "").toLowerCase();
    const mismatch =
      record.model !== null &&
      record.executedModel != null &&
      !reportsRequestedModel(record.model, record.executedModel);
    const cross = isCrossFamily(record) && !mismatch;
    const qualifying = isQualifyingReview(record, allowSameFamily) && !mismatch;
    if (qualifying) out.cross.push(record);
    const verdict = parseVerdict(record.assistantText || "");
    if (status !== "completed" && status !== "done") {
      if (RUNNING_STATUSES.has(status)) {
        out.running.push(record);
      } else if (ABORTED_STATUSES.has(status) && verdict === null) {
        abortedNoVerdict.push(record);
      } else {
        out.missingVerdict.push(record);
      }
      continue;
    }
    // An acceptance authorizes nothing until the reviewer's own work ends; a rejection needs no proof.
    if (record.childWork === "open" && verdict !== "REJECT") {
      out.running.push(record);
      continue;
    }
    if (record.childWork === "failed" && verdict !== null && verdict !== "REJECT") {
      abortedNoVerdict.push(record);
      continue;
    }
    if (verdict === null) {
      out.completedMissingVerdict.push(record);
      out.missingVerdict.push(record);
      if (!qualifying) sameNoVerdict.add(record);
      continue;
    }
    if (qualifying) out.crossCompleted.push(record);
    if (verdict === "REJECT") {
      out.rejected.push(record);
      if (qualifying) out.crossNonAccept.push(record);
    } else if (verdict === "ACCEPT WITH CHANGES") {
      out.changesNeeded.push(record);
      if (qualifying) out.crossNonAccept.push(record);
    } else if (mismatch) {
      out.modelMismatch.push(record);
    } else {
      (cross ? out.acceptedCross : out.acceptedSame).push(record);
    }
  }
  const hasCross = out.crossCompleted.length > 0;
  if (hasCross && sameNoVerdict.size > 0) {
    out.completedMissingVerdict = out.completedMissingVerdict.filter((r) => !sameNoVerdict.has(r));
    out.missingVerdict = out.missingVerdict.filter((r) => !sameNoVerdict.has(r));
  }
  const crossDoneTimestamps = out.crossCompleted
    .map(completedDoneTsMicros)
    .filter((us): us is bigint => us !== null);
  for (const ab of abortedNoVerdict) {
    const abMaxUs = abortMaxTsMicros(ab);
    if (
      (!isQualifyingReview(ab, allowSameFamily) && hasCross) ||
      (abMaxUs !== null && crossDoneTimestamps.some((okUs) => okUs > abMaxUs))
    ) {
      out.supersededAborts.push(ab);
    } else {
      out.unretriedAborts.push(ab);
      out.missingVerdict.push(ab);
    }
  }
  return out;
}

type ReviewBrief = Pick<ReviewRecord, "projectId" | "userText">;

interface ProposalMeta<Rec extends ReviewBrief = ReviewRecord> {
  readonly rec: Rec;
  readonly sha: string | null;
  readonly allShas: ReadonlySet<string>;
  readonly priorShas: ReadonlySet<string>;
  readonly projectId: string;
  readonly canonPath: string | null;
}

function extractProposalMeta<Rec extends ReviewBrief>(rec: Rec): ProposalMeta<Rec> {
  const utext = reviewIdentityText(rec.userText ?? "");
  const shas = extractProposalShas(utext);
  const priors = new Set<string>();
  for (const found of lineMatches(utext, PRIOR_PROPOSAL_SHA_LINE_RE)) {
    priors.add(found.match[1]!.toLowerCase());
  }
  const pmatch = firstLine(utext, PROPOSAL_PATH_LINE_RE);
  const cpath = pmatch !== undefined ? canonicalPathKey(pmatch.match[1]) : null;
  return {
    rec,
    sha: shas.at(-1) ?? null,
    allShas: new Set(shas),
    priorShas: priors,
    projectId: rec.projectId ?? "",
    canonPath: cpath,
  };
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

function proposalLineageRecords<Rec extends ReviewBrief>(
  allRecords: ReadonlyArray<Rec>,
  targetSha: string,
  targetCanonPath: string | null = null,
  seedPriorSha: string | null = null,
  includePathLineage = false,
): Array<ProposalMeta<Rec>> {
  const metas = allRecords.map((rec) => extractProposalMeta(rec)).filter((m) => m.sha !== null);
  if (metas.length === 0) return [];

  const seedIndices = new Set<number>();
  metas.forEach((m, i) => {
    if (targetSha && m.allShas.has(targetSha)) seedIndices.add(i);
    if (seedPriorSha && m.allShas.has(seedPriorSha)) seedIndices.add(i);
  });
  if ((includePathLineage || seedIndices.size === 0 || seedPriorSha) && targetCanonPath) {
    metas.forEach((m, i) => {
      if (m.canonPath === targetCanonPath) seedIndices.add(i);
    });
  }
  if (seedIndices.size === 0) return [];

  const visited = new Set<number>(seedIndices);
  const queue = [...seedIndices];
  while (queue.length > 0) {
    const cur = metas[queue.shift()!]!;
    for (let j = 0; j < metas.length; j++) {
      if (visited.has(j)) continue;
      const other = metas[j]!;
      const connected =
        setsIntersect(cur.allShas, other.allShas) ||
        setsIntersect(cur.allShas, other.priorShas) ||
        setsIntersect(other.allShas, cur.priorShas) ||
        (cur.projectId.length > 0 &&
          cur.projectId === other.projectId &&
          cur.canonPath !== null &&
          cur.canonPath === other.canonPath);
      if (connected) {
        visited.add(j);
        queue.push(j);
      }
    }
  }
  return [...visited].sort((a, b) => a - b).map((i) => metas[i]!);
}

function recordsByHash(metas: ReadonlyArray<ProposalMeta>): Map<string, Array<ReviewRecord>> {
  const byHash = new Map<string, Array<ReviewRecord>>();
  for (const m of metas) {
    const list = byHash.get(m.sha!);
    if (list === undefined) byHash.set(m.sha!, [m.rec]);
    else list.push(m.rec);
  }
  return byHash;
}

function isPostCutoffLineage(lineageMetas: ReadonlyArray<ProposalMeta>, cutoffUs: bigint): boolean {
  if (lineageMetas.length === 0) return true;
  let minUs: bigint | null = null;
  for (const m of lineageMetas) {
    const us = parseIsoUtcMicros(m.rec.createdAt);
    if (us !== null && (minUs === null || us < minUs)) minUs = us;
  }
  if (minUs === null) return true;
  return minUs >= cutoffUs;
}

interface NonAcceptRun {
  readonly contentSha: string;
  readonly threadId: string;
  readonly rec: ReviewRecord;
}

function countCompletedNonAcceptedRuns(
  byHash: ReadonlyMap<string, ReadonlyArray<ReviewRecord>>,
  allowSameFamily = false,
): Array<NonAcceptRun> {
  const runs: Array<NonAcceptRun> = [];
  const seen = new Set<string>();
  const entries = [...byHash.entries()].sort(([a], [b]) => cmpAscii(a, b));
  for (const [contentSha, recs] of entries) {
    const cls = classifyRecords(recs, allowSameFamily);
    for (const rec of cls.crossNonAccept) {
      const runKey = `${rec.threadId || ""}\0${rec.runId || ""}`;
      if (seen.has(runKey)) continue;
      seen.add(runKey);
      runs.push({ contentSha, threadId: rec.threadId || "", rec });
    }
  }
  return runs;
}

function countNonAcceptedRounds(
  byHash: ReadonlyMap<string, ReadonlyArray<ReviewRecord>>,
  allowSameFamily = false,
): Map<string, Array<ReviewRecord>> {
  const nonAccepted = new Map<string, Array<ReviewRecord>>();
  const entries = [...byHash.entries()].sort(([a], [b]) => cmpAscii(a, b));
  for (const [contentSha, recs] of entries) {
    const cls = classifyRecords(recs, allowSameFamily);
    const hasAccept =
      cls.acceptedCross.length > 0 ||
      (allowSameFamily && cls.acceptedSame.some(isFreshContextReview));
    const unanimousAccept =
      hasAccept &&
      cls.rejected.length === 0 &&
      cls.changesNeeded.length === 0 &&
      cls.running.length === 0 &&
      cls.missingVerdict.length === 0;
    if (cls.crossNonAccept.length > 0 && !unanimousAccept) {
      nonAccepted.set(contentSha, [...cls.crossNonAccept]);
    }
  }
  return nonAccepted;
}

function formatProposalCapMessage(nonAcceptRuns: ReadonlyArray<NonAcceptRun>): string {
  const bySha = new Map<string, Array<string>>();
  for (const item of nonAcceptRuns) {
    const list = bySha.get(item.contentSha);
    if (list === undefined) bySha.set(item.contentSha, [item.threadId]);
    else list.push(item.threadId);
  }
  const details = [...bySha.entries()]
    .sort(([a], [b]) => cmpAscii(a, b))
    .map(([h, tids]) => `${h.slice(0, 12)} (${tids.join(",")})`)
    .join("; ");
  return (
    `BLOCKED: TWO_ROUND_CAP_REACHED ${DASH} ${nonAcceptRuns.length} completed non-accepted proposal review runs ` +
    `reached the ${MAX_PROPOSAL_REJECTED_ROUNDS}-round cap [${details}]. ` +
    "Stop and escalate as SPLIT after Round 2 or return to the user with a different approach."
  );
}

function formatFiveRoundCapMessage(
  nonAccepted: ReadonlyMap<string, ReadonlyArray<ReviewRecord>>,
): string {
  const details = [...nonAccepted.entries()]
    .sort(([a], [b]) => cmpAscii(a, b))
    .map(([h, recs]) => `${h.slice(0, 12)} (${recs.map((r) => r.threadId).join(",")})`)
    .join("; ");
  return (
    `BLOCKED: FIVE_ROUND_CAP_REACHED ${DASH} ${nonAccepted.size} distinct non-accepted review rounds ` +
    `reached the ${MAX_BUILD_REJECTED_ROUNDS}-round cap [${details}]. ` +
    "Stop and return to the user with what kept failing and a different approach."
  );
}

function findCitedPriorSplitReviews(
  splitSec: string,
  sha: string,
  byHash: ReadonlyMap<string, ReadonlyArray<ReviewRecord>>,
  options: {
    readonly requireNonAccept: boolean;
    readonly beforeTs: bigint | null;
    readonly allowSameFamily?: boolean | undefined;
  },
): { readonly priorRounds: number; readonly priorRecords: Array<ReviewRecord> } {
  const priorHashes: Array<string> = [];
  const seenHashes = new Set<string>();
  SHA64_RE.lastIndex = 0;
  for (const match of splitSec.matchAll(SHA64_RE)) {
    const h = match[1]!.toLowerCase();
    if (h === sha || seenHashes.has(h)) continue;
    seenHashes.add(h);
    priorHashes.push(h);
  }
  const priorRecords: Array<ReviewRecord> = [];
  let priorRounds = 0;
  for (const ph of priorHashes) {
    const precs = byHash.get(ph);
    if (!precs || precs.length === 0) continue;
    const pcls = classifyRecords(precs, options.allowSameFamily ?? false);
    let qualifying = options.requireNonAccept ? pcls.crossNonAccept : pcls.crossCompleted;
    if (options.beforeTs !== null) {
      const limit = options.beforeTs;
      qualifying = qualifying.filter((r) => {
        const pts = completedDoneTsMicros(r);
        return pts !== null && pts < limit;
      });
    }
    if (qualifying.length > 0) {
      priorRounds += 1;
      priorRecords.push(...qualifying);
    }
  }
  return { priorRounds, priorRecords };
}

function missingVerdictLine(cls: Classified): string {
  const missingIds = ids(cls.missingVerdict).join(",");
  const lostWork = cls.missingVerdict.filter((record) => record.childWork === "failed");
  if (lostWork.length > 0) {
    return (
      `BLOCKED: MISSING_VERDICT_LINE ${DASH} Review(s) ${ids(lostWork).join(",")} answered, but their task was cancelled or work they left running failed or was lost. ` +
      "Way out: retry the cross-family review on the same hash."
    );
  }
  if (cls.unretriedAborts.length === cls.missingVerdict.length) {
    return (
      `BLOCKED: MISSING_VERDICT_LINE ${DASH} Aborted/failed review(s) ${missingIds} did not finish with a verdict. ` +
      "Way out: retry the cross-family review on the same hash, or revise the draft and dispatch a fresh `delegate_task` `proposalReview`."
    );
  }
  return (
    `BLOCKED: MISSING_VERDICT_LINE ${DASH} Completed/stopped review(s) ${missingIds} lack a standalone \`VERDICT:\` line. ` +
    "Way out: edit the draft and dispatch a fresh `delegate_task` `proposalReview`."
  );
}

export type ProposalReviewMode = "cross-family" | "fresh-context";

export interface GateResult {
  readonly code: GateCode;
  /** True for READY and SPLIT, the gate's exit code 0. */
  readonly ok: boolean;
  readonly exitCode: 0 | 2;
  /** The line `proposal_gate.py check` prints. */
  readonly line: string;
  /** Normalized text, or null when the bytes are not UTF-8. */
  readonly text: string | null;
  readonly sha256: string | null;
  readonly splitError: "HEADING_AFTER_REVIEW_HISTORY" | null;
  readonly summaryOk: boolean;
  readonly summaryMessage: string | null;
  /** Review threads that decided the outcome, for links. */
  readonly reviewThreadIds: ReadonlyArray<string>;
  /** Families of the accepting reviewers, for READY and SPLIT. */
  readonly families: ReadonlyArray<Family>;
  /** Whether the gate was satisfied by independent cross-family reviewers or fresh-context same-family reviewers. */
  readonly reviewMode?: ProposalReviewMode | undefined;
  /** Where the accepted reviewer says the change works, for READY. */
  readonly whereItWorks?: WhereItWorks | undefined;
}

interface ReviewedDraft {
  readonly sha256: string;
  /** `canonicalPathKey` of the draft; finds its lineage while no review names `sha256`. */
  readonly canonPath: string | null;
  /** Hash of the reviewed draft that a confirmation round follows. */
  readonly priorSha256?: string | undefined;
  /** Also finds the lineage of `canonPath` when a review names `sha256`, perhaps at another path. */
  readonly includePathLineage?: boolean | undefined;
}

export type ReviewLookup = (
  draft: ReviewedDraft,
) => Effect.Effect<ReadonlyArray<ReviewRecord>, ProposalGateDbError>;

export interface CheckDraftOptions {
  readonly draftPath?: string | undefined;
  readonly capCutoff?: string | undefined;
  readonly schemaCutoff?: string | undefined;
  readonly allowSameFamily?: boolean | undefined;
}

const ids = (records: ReadonlyArray<ReviewRecord>) => records.map((record) => record.threadId);
const uniqueFamilies = (records: ReadonlyArray<ReviewRecord>) => [
  ...new Set(records.flatMap((record) => reviewerFamily(record) ?? [])),
];

/**
 * Why no further review of this draft may start, if so. Neither a cutoff nor `## Split positions`
 * allows a third round: a split settles finished reviews and never adds one.
 */
export const reviewDispatchRefusal = Effect.fn("ProposalGate.reviewDispatchRefusal")(function* (
  draft: ReviewedDraft,
  lookup: ReviewLookup,
  allowSameFamily: boolean,
) {
  const { sha256, canonPath, priorSha256 } = draft;
  const records = yield* lookup({ ...draft, includePathLineage: true });
  const byHash = recordsByHash(
    proposalLineageRecords(records, sha256, canonPath, priorSha256 ?? null, true),
  );
  const nonAccepted = countCompletedNonAcceptedRuns(byHash, allowSameFamily);
  if (nonAccepted.length >= MAX_PROPOSAL_REJECTED_ROUNDS) {
    return (
      `${formatProposalCapMessage(nonAccepted)} ` +
      "To continue with a rethought proposal, save it under a new draft path with `## Premise check` and no `priorDraftPath`."
    );
  }
  if (priorSha256 === undefined) return undefined;
  const prior = classifyRecords(byHash.get(priorSha256) ?? [], allowSameFamily);
  return prior.crossCompleted.length > 0
    ? undefined
    : `BLOCKED: NO_REVIEW ${DASH} No finished qualifying review is recorded for the prior draft ${priorSha256}. Pass the exact draft that review read, or leave out the prior draft for a blind review.`;
});

/** `proposal_gate.py check` on a draft's bytes. Never fails: an unreadable database is DB_UNAVAILABLE. */
export const checkDraftBytes = (
  bytes: Uint8Array,
  lookup: ReviewLookup,
  options?: CheckDraftOptions,
): Effect.Effect<GateResult> => {
  const raw = decodeDraftBytes(bytes);
  if (raw === undefined) {
    return Effect.succeed({
      code: "INVALID_UTF8",
      ok: false,
      exitCode: 2,
      line: `BLOCKED: INVALID_UTF8 ${DASH} The draft is not valid UTF-8.`,
      text: null,
      sha256: null,
      splitError: null,
      summaryOk: false,
      summaryMessage: null,
      reviewThreadIds: [],
      families: [],
    });
  }
  return checkDraftText(raw, lookup, options);
};

export const checkDraftText: (
  raw: string,
  lookup: ReviewLookup,
  options?: CheckDraftOptions,
) => Effect.Effect<GateResult> = Effect.fn("ProposalGate.checkDraftText")(function* (
  raw: string,
  lookup: ReviewLookup,
  options?: CheckDraftOptions,
) {
  const { body, error } = splitHashedBody(raw);
  const summary = validateSummary(body);
  const sha = canonicalSha256(body);
  const base = {
    text: normalizeText(raw),
    sha256: sha,
    splitError: error,
    summaryOk: summary.ok,
    summaryMessage: summary.message,
  };
  const blocked = (
    code: GateCode,
    line: string,
    records: ReadonlyArray<ReviewRecord> = [],
  ): GateResult => ({
    ...base,
    code,
    ok: false,
    exitCode: 2,
    line,
    reviewThreadIds: [...new Set(ids(records))],
    families: [],
  });

  const rawCutoff = options?.capCutoff === undefined ? PROPOSAL_CAP_CUTOFF_UTC : options.capCutoff;
  const cutoffUs = parseIsoUtcMicros(rawCutoff);
  if (cutoffUs === null) {
    return blocked(
      "INVALID_CAP_CUTOFF",
      `BLOCKED: INVALID_CAP_CUTOFF ${DASH} Invalid ISO-8601 UTC cutoff: ${pyRepr(rawCutoff)}`,
    );
  }
  const rawSchemaCutoff =
    options?.schemaCutoff === undefined ? SCHEMA_CUTOFF_UTC : options.schemaCutoff;
  const schemaCutoffUs = parseIsoUtcMicros(rawSchemaCutoff);
  if (schemaCutoffUs === null) {
    return blocked(
      "INVALID_SCHEMA_CUTOFF",
      `BLOCKED: INVALID_SCHEMA_CUTOFF ${DASH} Invalid ISO-8601 UTC schema cutoff: ${pyRepr(rawSchemaCutoff)}`,
    );
  }
  if (error !== null) {
    return blocked(
      error,
      `BLOCKED: ${error} ${DASH} Do not place any \`## \` heading after \`## Review History\`.`,
    );
  }
  if (!summary.ok) {
    return blocked("MISSING_SUMMARY", `BLOCKED: MISSING_SUMMARY ${DASH} ${summary.message}`);
  }

  const unavailable = (cause: ProposalGateDbError) =>
    blocked("DB_UNAVAILABLE", `BLOCKED: DB_UNAVAILABLE ${DASH} ${cause.message}`);
  const canonPath = canonicalPathKey(options?.draftPath);
  const reviews = yield* lookup({ sha256: sha, canonPath }).pipe(Effect.result);
  if (reviews._tag === "Failure") return unavailable(reviews.failure);

  const lineageMetas = proposalLineageRecords(reviews.success, sha, canonPath);
  const byHash = recordsByHash(lineageMetas);
  const postCutoff = isPostCutoffLineage(lineageMetas, cutoffUs);
  if (isPostCutoffLineage(lineageMetas, schemaCutoffUs)) {
    const schema = validateFactualSchema(body);
    if (!schema.ok) {
      return blocked(
        "MISSING_FACTUAL_SCHEMA",
        `BLOCKED: MISSING_FACTUAL_SCHEMA ${DASH} ${schema.message}`,
      );
    }
  }
  let nonAcceptedPreCutoff: Map<string, Array<ReviewRecord>> = new Map();
  const allowSameFamily = options?.allowSameFamily === true;

  if (postCutoff) {
    const nonAcceptRuns = countCompletedNonAcceptedRuns(byHash, allowSameFamily);
    const totalNonAccepted = nonAcceptRuns.length;
    if (totalNonAccepted > MAX_PROPOSAL_REJECTED_ROUNDS) {
      return blocked(
        "TWO_ROUND_CAP_REACHED",
        formatProposalCapMessage(nonAcceptRuns),
        nonAcceptRuns.map((r) => r.rec),
      );
    }
    if (totalNonAccepted === MAX_PROPOSAL_REJECTED_ROUNDS) {
      const currentNonAcceptRuns = nonAcceptRuns.filter((item) => item.contentSha === sha);
      const priorNonAcceptRuns = nonAcceptRuns.filter((item) => item.contentSha !== sha);
      if (!(priorNonAcceptRuns.length === 1 && currentNonAcceptRuns.length === 1)) {
        return blocked(
          "TWO_ROUND_CAP_REACHED",
          formatProposalCapMessage(nonAcceptRuns),
          nonAcceptRuns.map((r) => r.rec),
        );
      }
      const records = byHash.get(sha) ?? [];
      const cls = classifyRecords(records, allowSameFamily);
      if (cls.running.length > 0) {
        return blocked(
          "REVIEW_RUNNING",
          `BLOCKED: REVIEW_RUNNING ${DASH} Wait for running review(s): ${ids(cls.running).join(",")}`,
          cls.running,
        );
      }
      if (cls.missingVerdict.length > 0) {
        return blocked("MISSING_VERDICT_LINE", missingVerdictLine(cls), cls.missingVerdict);
      }
      const splitSec = extractSection(body, "Split positions");
      const curTs = completedDoneTsMicros(currentNonAcceptRuns[0]!.rec);
      if (
        curTs !== null &&
        cls.crossCompleted.length > 0 &&
        (cls.rejected.length > 0 || cls.changesNeeded.length > 0) &&
        splitSec &&
        codePoints(splitSec.replace(PY_SPACE_RUN, "")) >= MIN_RECAP_CHARS
      ) {
        const { priorRounds, priorRecords } = findCitedPriorSplitReviews(splitSec, sha, byHash, {
          requireNonAccept: true,
          beforeTs: curTs,
          allowSameFamily,
        });
        if (priorRounds >= 1) {
          const deciding = [...priorRecords, ...cls.crossCompleted];
          const all = [...new Set(ids(deciding))];
          return {
            ...base,
            code: "SPLIT" as const,
            ok: true,
            exitCode: 0,
            line: `GATE_STAMP: SPLIT sha256=${sha.slice(0, 12)} reviews=${all.join(",")}\n${CHAT_REPLY_REMINDER}`,
            reviewThreadIds: all,
            families: uniqueFamilies(deciding),
            reviewMode: deciding.every(isCrossFamily) ? "cross-family" : "fresh-context",
          } satisfies GateResult;
        }
      }
      return blocked(
        "TWO_ROUND_CAP_REACHED",
        formatProposalCapMessage(nonAcceptRuns),
        nonAcceptRuns.map((r) => r.rec),
      );
    }
  } else {
    nonAcceptedPreCutoff = countNonAcceptedRounds(byHash, allowSameFamily);
    if (nonAcceptedPreCutoff.size >= MAX_BUILD_REJECTED_ROUNDS) {
      return blocked(
        "FIVE_ROUND_CAP_REACHED",
        formatFiveRoundCapMessage(nonAcceptedPreCutoff),
        [...nonAcceptedPreCutoff.values()].flat(),
      );
    }
  }

  const records = byHash.get(sha) ?? [];
  if (records.length === 0) {
    return blocked(
      "NO_REVIEW",
      `BLOCKED: NO_REVIEW ${DASH} No delegated review child found for PROPOSAL_SHA256 ${sha}. ` +
        "Dispatch a cross-family review with `delegate_task` (`proposalReview.draftPath`).",
    );
  }
  const cls = classifyRecords(records, allowSameFamily);
  if (cls.running.length > 0) {
    return blocked(
      "REVIEW_RUNNING",
      `BLOCKED: REVIEW_RUNNING ${DASH} Wait for running review(s): ${ids(cls.running).join(",")}`,
      cls.running,
    );
  }
  if (cls.missingVerdict.length > 0) {
    return blocked("MISSING_VERDICT_LINE", missingVerdictLine(cls), cls.missingVerdict);
  }

  if (!postCutoff) {
    const splitSec = extractSection(body, "Split positions");
    if (
      cls.crossCompleted.length > 0 &&
      (cls.rejected.length > 0 || cls.changesNeeded.length > 0) &&
      splitSec &&
      codePoints(splitSec.replace(PY_SPACE_RUN, "")) >= MIN_RECAP_CHARS
    ) {
      const { priorRounds, priorRecords } = findCitedPriorSplitReviews(splitSec, sha, byHash, {
        requireNonAccept: false,
        beforeTs: null,
        allowSameFamily,
      });
      if (priorRounds >= 1) {
        const deciding = [...priorRecords, ...cls.crossCompleted];
        const all = [...new Set(ids(deciding))];
        return {
          ...base,
          code: "SPLIT" as const,
          ok: true,
          exitCode: 0,
          line: `GATE_STAMP: SPLIT sha256=${sha.slice(0, 12)} reviews=${all.join(",")}\n${CHAT_REPLY_REMINDER}`,
          reviewThreadIds: all,
          families: uniqueFamilies(deciding),
          reviewMode: deciding.every(isCrossFamily) ? "cross-family" : "fresh-context",
        } satisfies GateResult;
      }
    }
  }

  if (cls.rejected.length > 0) {
    return blocked(
      "REVIEW_REJECTED",
      `BLOCKED: REVIEW_REJECTED ${DASH} Review(s) ${ids(cls.rejected).join(",")} returned VERDICT: REJECT. ` +
        "Save the revision as a new draft and run Round 2 with `delegate_task` (`proposalReview.priorDraftPath` = the reviewed draft), or include `## Split positions` citing the prior draft's full SHA-256 before running Round 2.",
      cls.rejected,
    );
  }
  if (cls.changesNeeded.length > 0) {
    return blocked(
      "CHANGES_NEED_CONFIRMATION",
      `BLOCKED: CHANGES_NEED_CONFIRMATION ${DASH} Review(s) ${ids(cls.changesNeeded).join(",")} returned VERDICT: ACCEPT WITH CHANGES. ` +
        "Save the adopted changes as a new draft and confirm them cross-family with `delegate_task` (`proposalReview.priorDraftPath` = the reviewed draft).",
      cls.changesNeeded,
    );
  }
  const freshSameAccepts = allowSameFamily ? cls.acceptedSame.filter(isFreshContextReview) : [];
  const acceptedQualifying = cls.acceptedCross.length > 0 ? cls.acceptedCross : freshSameAccepts;
  if (acceptedQualifying.length > 0) {
    if (!postCutoff && nonAcceptedPreCutoff.size >= PREMISE_CHECK_ROUNDS) {
      const pc = validatePremiseCheckBody(body);
      if (!pc.ok) {
        return blocked(
          "PREMISE_CHECK_REQUIRED",
          `BLOCKED: PREMISE_CHECK_REQUIRED ${DASH} ${nonAcceptedPreCutoff.size} prior non-accepted rounds in lineage. ${pc.message}`,
          acceptedQualifying,
        );
      }
    }
    return {
      ...base,
      code: "READY" as const,
      ok: true,
      exitCode: 0,
      line: `GATE_STAMP: READY sha256=${sha.slice(0, 12)} review=${ids(acceptedQualifying).join(",")}\n${CHAT_REPLY_REMINDER}`,
      reviewThreadIds: ids(acceptedQualifying),
      families: uniqueFamilies(acceptedQualifying),
      reviewMode: cls.acceptedCross.length > 0 ? "cross-family" : "fresh-context",
      whereItWorks: whereItWorksOf(acceptedQualifying),
    } satisfies GateResult;
  }
  if (cls.modelMismatch.length > 0) {
    const details = cls.modelMismatch
      .map(
        (r) =>
          `${r.threadId} (requested ${r.model ?? "unknown"}, executed ${r.executedModel ?? "unknown"})`,
      )
      .join(", ");
    return blocked(
      "MODEL_MISMATCH",
      `BLOCKED: MODEL_MISMATCH ${DASH} Review(s) ${details} did not execute the requested model.`,
      cls.modelMismatch,
    );
  }
  if (cls.acceptedSame.length > 0) {
    const unnamed = cls.acceptedSame.every(
      ({ parentRun }) => parentRun !== null && authorFamilyOf(parentRun) === null,
    );
    return blocked(
      "SAME_FAMILY",
      unnamed
        ? `BLOCKED: SAME_FAMILY ${DASH} Matching review(s) ${ids(cls.acceptedSame).join(",")} do not count. ${UNNAMED_AUTHOR}`
        : `BLOCKED: SAME_FAMILY ${DASH} Matching review(s) ${ids(cls.acceptedSame).join(",")} ran on the same model family as the dispatching run.`,
      cls.acceptedSame,
    );
  }
  return blocked(
    "NO_REVIEW",
    `BLOCKED: NO_REVIEW ${DASH} No qualifying cross-family review found for PROPOSAL_SHA256 ${sha}.`,
  );
});
