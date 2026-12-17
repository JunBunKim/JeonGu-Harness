import { workflowResultLines } from "@t3tools/client-runtime/workflows";
import type { WorkflowStep } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

import type { CardSourceFile } from "./workflowCardSources";

export type DecisionItemStatus = "waiting" | "approved" | "open";

export interface DecisionSource {
  readonly path: string;
  readonly quote: string;
}

export interface DecisionItem {
  readonly topic: string;
  readonly status: DecisionItemStatus;
  readonly statement: string;
  readonly sources: ReadonlyArray<DecisionSource>;
}

export interface DecisionConflict {
  readonly claim: string;
  readonly claimSource: string;
  readonly truth: string;
  readonly sources: ReadonlyArray<DecisionSource>;
}

export interface DecisionCardCounts {
  readonly waiting: number;
  readonly approved: number;
  readonly open: number;
  readonly conflicts: number;
  readonly unverified: number;
  readonly quotesChecked: number;
}

export interface DecisionCardData {
  readonly version: 1;
  readonly projectRoot: string;
  readonly question: string;
  readonly summary: string;
  readonly note: string | null;
  readonly counts: DecisionCardCounts;
  readonly items: ReadonlyArray<DecisionItem>;
  readonly conflicts: ReadonlyArray<DecisionConflict>;
  readonly unverified: ReadonlyArray<string>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const own = (obj: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * True only when `raw` is a clean project-relative path that stays strictly inside the project
 * root. Rejects rooted paths (`/x`, `\x`), drive letters (`C:...`), UNC prefixes (`\\...`),
 * control characters, and `..` segments both raw and after iterative URL decoding.
 */
export function isSafeRelativeSourcePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed !== raw) return false;
  if (CONTROL_CHARS.test(raw)) return false;

  const variants = new Set<string>([raw]);
  let current = raw;
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      variants.add(decoded);
      current = decoded;
    } catch {
      return false;
    }
  }

  for (const candidate of variants) {
    if (CONTROL_CHARS.test(candidate)) return false;
    if (candidate.startsWith("/") || candidate.startsWith("\\")) return false;
    if (DRIVE_PREFIX.test(candidate)) return false;
    if (candidate.startsWith("//") || candidate.startsWith("\\\\")) return false;
    const segments = candidate.split(/[\\/]+/);
    if (segments.some((seg) => seg === "..")) return false;
  }

  return true;
}

/** Strips internal 32-hex memory run IDs from conflict source labels. */
export function cleanClaimSourceLabel(raw: string): string {
  return raw
    .replace(/\bMemory\s+runs?\s+[0-9a-f]{32}(?:\s*(?:,|and)\s*[0-9a-f]{32})*/gi, "Team memory")
    .replace(/\b[0-9a-f]{32}\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

const parseSource = (value: unknown): DecisionSource | null => {
  if (!isPlainObject(value)) return null;
  const path = own(value, "path");
  const quote = own(value, "quote");
  if (typeof path !== "string" || typeof quote !== "string") return null;
  return { path, quote };
};

const parseSourceList = (value: unknown): ReadonlyArray<DecisionSource> | null => {
  if (!Array.isArray(value)) return null;
  const out: DecisionSource[] = [];
  for (const entry of value) {
    const parsed = parseSource(entry);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
};

const VALID_STATUSES = new Set<string>(["waiting", "approved", "open"]);

const parseItem = (value: unknown): DecisionItem | null => {
  if (!isPlainObject(value)) return null;
  const topic = own(value, "topic");
  const status = own(value, "status");
  const statement = own(value, "statement");
  const sources = parseSourceList(own(value, "sources"));
  if (
    typeof topic !== "string" ||
    typeof status !== "string" ||
    !VALID_STATUSES.has(status) ||
    typeof statement !== "string" ||
    sources === null
  ) {
    return null;
  }
  return {
    topic,
    status: status as DecisionItemStatus,
    statement,
    sources,
  };
};

const parseConflict = (value: unknown): DecisionConflict | null => {
  if (!isPlainObject(value)) return null;
  const claim = own(value, "claim");
  const claimSource = own(value, "claimSource");
  const truth = own(value, "truth");
  const sources = parseSourceList(own(value, "sources"));
  if (
    typeof claim !== "string" ||
    typeof claimSource !== "string" ||
    typeof truth !== "string" ||
    sources === null
  ) {
    return null;
  }
  return {
    claim,
    claimSource: cleanClaimSourceLabel(claimSource),
    truth,
    sources,
  };
};

/**
 * Extracts and validates `request.data.decision` (`version === 1`). Returns `null` on missing or
 * malformed input so `WorkflowInbox` cleanly falls back to Markdown + upstream `Evidence`.
 */
export function parseDecisionCardData(request: unknown): DecisionCardData | null {
  try {
    if (!isPlainObject(request)) return null;
    const data = own(request, "data");
    if (!isPlainObject(data)) return null;
    const raw = own(data, "decision");
    if (!isPlainObject(raw)) return null;

    if (own(raw, "version") !== 1) return null;
    const projectRoot = own(raw, "projectRoot");
    const question = own(raw, "question");
    const summary = own(raw, "summary");
    const note = own(raw, "note");
    if (
      typeof projectRoot !== "string" ||
      projectRoot.trim() === "" ||
      typeof question !== "string" ||
      typeof summary !== "string" ||
      (note !== null && note !== undefined && typeof note !== "string")
    ) {
      return null;
    }

    const rawItems = own(raw, "items");
    const rawConflicts = own(raw, "conflicts");
    const rawUnverified = own(raw, "unverified");
    if (!Array.isArray(rawItems) || !Array.isArray(rawConflicts) || !Array.isArray(rawUnverified)) {
      return null;
    }

    const items: DecisionItem[] = [];
    for (const entry of rawItems) {
      const parsed = parseItem(entry);
      if (parsed === null) return null;
      items.push(parsed);
    }

    const conflicts: DecisionConflict[] = [];
    for (const entry of rawConflicts) {
      const parsed = parseConflict(entry);
      if (parsed === null) return null;
      conflicts.push(parsed);
    }

    const unverified: string[] = [];
    for (const entry of rawUnverified) {
      if (typeof entry !== "string") return null;
      unverified.push(entry);
    }

    const quotesChecked =
      items.reduce((sum, item) => sum + item.sources.length, 0) +
      conflicts.reduce((sum, conflict) => sum + conflict.sources.length, 0);

    return {
      version: 1,
      projectRoot: projectRoot.replaceAll("\\", "/").replace(/\/+$/, ""),
      question,
      summary,
      note: typeof note === "string" && note.trim() !== "" ? note : null,
      counts: {
        waiting: items.filter((item) => item.status === "waiting").length,
        approved: items.filter((item) => item.status === "approved").length,
        open: items.filter((item) => item.status === "open").length,
        conflicts: conflicts.length,
        unverified: unverified.length,
        quotesChecked,
      },
      items,
      conflicts,
      unverified,
    };
  } catch {
    return null;
  }
}

/** Neutral factual count summary (workflow-authored; never uses Phase 2 host-badge wording). */
export function formatDecisionCountLine(counts: DecisionCardCounts): string {
  const parts = [
    `${counts.waiting} wait on you`,
    `${counts.approved} approved`,
    `${counts.open} open`,
    `${counts.conflicts} ${counts.conflicts === 1 ? "conflict" : "conflicts"}`,
    `${counts.quotesChecked} ${counts.quotesChecked === 1 ? "quote" : "quotes"} checked`,
  ];
  if (counts.unverified > 0) {
    parts.push(`${counts.unverified} not verified`);
  }
  return parts.join(" · ");
}

/**
 * Builds a `CardSourceFile` target for a verified relative source path, or `null` if the path
 * fails `isSafeRelativeSourcePath` (which causes the chip to render as inert plain text).
 */
export function buildSafeSourceTarget(
  projectRoot: string,
  relativePath: string,
  quote: string,
): CardSourceFile | null {
  const root = projectRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  if (root === "" || !isSafeRelativeSourcePath(relativePath)) return null;
  const cleanRel = relativePath.replaceAll("\\", "/");
  return {
    path: `${root}/${cleanRel}`,
    cwd: root,
    relativePath: cleanRel,
    quote,
  };
}

const TRUNCATED_RESULT_MIN_LENGTH = 8_000;

/**
 * Formats one non-ask workflow step for `DecisionCard`'s collapsed `Run trace` disclosure.
 * Any `step.result` truncated by `WorkflowStore.ts` (`>= 8,000` chars ending in `"…"`) renders
 * `"Too long to show here"` and is never parsed or dumped.
 */
export function formatTraceStepSummary(
  step: WorkflowStep,
  resolve: MessageResolver = mSource,
): string {
  if (typeof step.said === "string" && step.said.trim() !== "") return step.said;
  if (
    typeof step.result === "string" &&
    step.result.length >= TRUNCATED_RESULT_MIN_LENGTH &&
    step.result.endsWith("…")
  ) {
    return resolve(msg("Too long to show here"));
  }
  const lines = workflowResultLines(step.result)
    .map((line) => (line.label === null ? line.value : `${line.label}: ${line.value}`))
    .join(", ");
  return lines || step.status;
}

const normalizeForMatch = (char: string): string => {
  const code = char.charCodeAt(0);
  if (code === 0x2018 || code === 0x2019) return "'";
  if (code === 0x201c || code === 0x201d) return '"';
  if (code === 0x2013 || code === 0x2014) return "-";
  return char;
};

/**
 * Finds the character range `[start, end)` of `quote` inside `content`, tolerating collapsed
 * whitespace and typographic quotes/dashes (matching `sources.mjs:normalize`).
 */
export function findQuoteRange(
  content: string,
  quote: string,
): { readonly start: number; readonly end: number } | null {
  const trimmed = quote.trim();
  if (trimmed === "" || content === "") return null;

  const exact = content.indexOf(trimmed);
  if (exact !== -1) return { start: exact, end: exact + trimmed.length };

  const normQuote = trimmed
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (normQuote === "") return null;

  let normalized = "";
  const indexMap: number[] = [];
  let inSpace = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (/\s/.test(ch)) {
      if (normalized.length > 0 && !inSpace) {
        normalized += " ";
        indexMap.push(i);
        inSpace = true;
      }
    } else {
      normalized += normalizeForMatch(ch);
      indexMap.push(i);
      inSpace = false;
    }
  }

  const found = normalized.indexOf(normQuote);
  if (found === -1) return null;
  const start = indexMap[found];
  const lastIndex = indexMap[found + normQuote.length - 1];
  if (start === undefined || lastIndex === undefined) return null;
  return { start, end: lastIndex + 1 };
}
