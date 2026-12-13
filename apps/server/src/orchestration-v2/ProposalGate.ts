// oxlint-disable effecttsgo/node-builtin-import -- the canonical hash must be the same synchronous SHA-256 bytes as Python's hashlib.
// The server's proposal gate: the same answers as T3 Setup's pinned `proposal_gate.py` and
// `t3_registry.review_children_by_hash`, read from T3's own database. ProposalGate.parity.test.ts
// runs both on the same fixtures. Python's `re` treats only "\n" as a line break and has its own
// whitespace and word classes, so lines are split by hand and those classes are spelled out here.
import * as NodeCrypto from "node:crypto";
import { OrchestrationV2ReviewStatus, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const MIN_RECAP_CHARS = 10;
/** The em dash `proposal_gate.py` prints between a code and its reason; its lines must match byte for byte. */
const DASH = String.fromCharCode(0x2014);
export const PROPOSAL_DRAFT_MAX_BYTES = 256 * 1024;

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

export type GateCode =
  | "READY"
  | "SPLIT"
  | "NO_REVIEW"
  | "SAME_FAMILY"
  | "REVIEW_RUNNING"
  | "MISSING_VERDICT_LINE"
  | "REVIEW_REJECTED"
  | "CHANGES_NEED_CONFIRMATION"
  | "HEADING_AFTER_REVIEW_HISTORY"
  | "MISSING_SUMMARY"
  | "DB_UNAVAILABLE"
  | "INVALID_UTF8";

export type Family = "claude" | "codex" | "gemini";
export type Verdict = "ACCEPT" | "ACCEPT WITH CHANGES" | "REJECT";

/** Python's `str` whitespace (`\s`), which differs from JavaScript's: it has U+001C-U+001F and U+0085 but not U+FEFF. */
const PY_SPACE =
  "\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_SPACE_RUN = new RegExp(`[${PY_SPACE}]+`, "gu");
const PY_RECAP_STRIP = new RegExp(`[${PY_SPACE}*_\`]+`, "gu");
/** Python's Unicode `\w`: letters, numbers and underscore. */
const SHA64_RE = /(?<![\p{L}\p{N}_])([0-9a-f]{64})(?![\p{L}\p{N}_])/gu;

const ANY_H2_LINE = /^##[ \t]+(.+?)[ \t]*$/su;
const REVIEW_HISTORY_LINE = /^##[ \t]+Review History[ \t]*$/su;
const VERDICT_LINE =
  /^[ \t]*(?:\*\*)?VERDICT:[ \t]*(ACCEPT WITH CHANGES|ACCEPT|REJECT)(?:\*\*)?[ \t]*$/su;
const HEADING_LINES: Record<string, RegExp> = {
  Summary: /^##[ \t]+Summary[ \t]*$/iu,
  "In my own words": /^##[ \t]+In my own words[ \t]*$/iu,
  "Split positions": /^##[ \t]+Split positions[ \t]*$/iu,
};
const SUMMARY_LABELS = ["You want", "Changes", "Decision"] as const;
const LABEL_LINES: Record<(typeof SUMMARY_LABELS)[number], RegExp> = {
  "You want": /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?You want:(?:\*\*)?[ \t]*(.+?)[ \t]*$/isu,
  Changes: /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Changes:(?:\*\*)?[ \t]*(.+?)[ \t]*$/isu,
  Decision: /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Decision:(?:\*\*)?[ \t]*(.+?)[ \t]*$/isu,
};
const SUMMARY_FORM =
  "`## Summary` with `You want:` (jbk's goal and the problem behind it, in your own words, not what " +
  "you did), `Changes:` and `Decision:`";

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

const codePoints = (text: string) => [...text].length;

/** Strict UTF-8 that keeps a byte order mark, as Python's `read_text(encoding="utf-8")` does. */
export function decodeDraftBytes(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export const normalizeText = (raw: string) => raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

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
  const missing: Array<string> = [];
  for (const label of SUMMARY_LABELS) {
    const found = firstLine(section, LABEL_LINES[label]);
    if (found === undefined) {
      missing.push(`${label}: (missing)`);
      continue;
    }
    const value = (found.match[1] ?? "").replace(PY_RECAP_STRIP, "");
    if (codePoints(value) < MIN_RECAP_CHARS) {
      missing.push(`${label}: (too short, need >= ${MIN_RECAP_CHARS} non-space chars)`);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      message: `Incomplete \`## Summary\`: ${missing.join(", ")}. Needs ${SUMMARY_FORM}.`,
    };
  }
  return { ok: true, message: null };
}

export const canonicalSha256 = (body: string) =>
  NodeCrypto.createHash("sha256")
    .update(Buffer.from(`${body.replace(/\n+$/u, "")}\n`, "utf8"))
    .digest("hex");

export function familyOf(
  provider: string | null | undefined,
  providerInstanceId: string | null | undefined,
  model: string | null | undefined,
): Family | null {
  const m = (model ?? "").toLowerCase();
  if (m.startsWith("claude")) return "claude";
  if (
    m.startsWith("gpt-") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.includes("codex")
  ) {
    return "codex";
  }
  if (m.startsWith("gemini")) return "gemini";
  for (const raw of [providerInstanceId, provider]) {
    const s = (raw ?? "").toLowerCase();
    if (s.includes("claude")) return "claude";
    if (s.includes("codex") || s.includes("openai")) return "codex";
    if (s.includes("antigravity") || s.includes("gemini")) return "gemini";
  }
  return null;
}

/** The last standalone `VERDICT:` line, never read from prose. A "\r" before the line end does not count, as in Python. */
export function parseVerdict(assistantText: string | null | undefined): Verdict | null {
  if (!assistantText) return null;
  let last: string | undefined;
  for (const found of lineMatches(assistantText, VERDICT_LINE)) last = found.match[1];
  return last === undefined ? null : (last.toUpperCase() as Verdict);
}

export interface ReviewRun {
  readonly runId: string;
  readonly provider: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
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
  readonly assistantText: string;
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
  sql
    .unsafe<Row>(text, params as Array<unknown>)
    .pipe(Effect.map((rows) => rows as ReadonlyArray<Row>));

const isDbError = Schema.is(ProposalGateDbError);
const toDbError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchDefect((cause) => Effect.fail(new ProposalGateDbError({ cause }))),
    Effect.mapError((cause) => (isDbError(cause) ? cause : new ProposalGateDbError({ cause }))),
  );

/** One delegated child's review record, read as `t3_registry.review_children_by_hash` reads it. */
const reviewRecordFor = Effect.fn("ProposalGate.reviewRecordFor")(function* (
  sql: SqlClient.SqlClient,
  childId: string,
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
  const [run] = yield* query(
    sql,
    `
                SELECT run_id, status, payload_json
                FROM orchestration_v2_projection_runs
                WHERE thread_id = ?
                ORDER BY ordinal DESC LIMIT 1
            `,
    [childId],
  );
  if (run === undefined) return undefined;
  const rpayload = parseJson(run.payload_json);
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
    requestedAt: asText(rpayload.requestedAt),
    completedAt: asText(rpayload.completedAt),
    assistantText: assistant === undefined ? "" : (asText(or(assistant.text, "")) ?? ""),
  };
  return record;
});

/** `t3_registry.review_children_by_hash`: the same SQL on T3's own connection. */
export const reviewChildrenByHash = (
  sql: SqlClient.SqlClient,
  proposalSha256: string,
): Effect.Effect<ReadonlyArray<ReviewRecord>, ProposalGateDbError> =>
  toDbError(reviewChildrenByHashUnmapped(sql, proposalSha256));

const reviewChildrenByHashUnmapped = Effect.fn("ProposalGate.reviewChildrenByHash")(function* (
  sql: SqlClient.SqlClient,
  proposalSha256: string,
) {
  if (proposalSha256.length !== 64) return [];
  const needle = `PROPOSAL_SHA256: ${proposalSha256}`;
  const matches = yield* query(
    sql,
    `
            SELECT DISTINCT m.thread_id AS thread_id
            FROM orchestration_v2_projection_messages m
            JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            WHERE m.role = 'user'
              AND t.deleted_at IS NULL
              AND instr(COALESCE(json_extract(m.payload_json, '$.text'), ''), ?) > 0
              AND (m.thread_id LIKE 'thread:delegated-task:%'
                   OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent')
        `,
    [needle],
  );
  const results: Array<ReviewRecord> = [];
  for (const match of matches) {
    const record = yield* reviewRecordFor(sql, String(match.thread_id));
    if (record !== undefined) results.push(record);
  }
  return results;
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

const BRIEF_HASH = /PROPOSAL_SHA256: [0-9a-f]{64}/u;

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
  const records: Array<ReviewRecord> = [];
  for (const child of children) {
    if (!BRIEF_HASH.test(String(child.brief ?? ""))) continue;
    const record = yield* reviewRecordFor(sql, String(child.thread_id));
    if (record !== undefined) records.push(record);
  }
  return records;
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
  const cls = classifyRecords(records);
  if (cls.cross.length === 0) return status("same_family_only", records);
  if (cls.running.length > 0) return status("running", cls.running);
  if (cls.missingVerdict.length > 0) return status("missing_verdict", cls.missingVerdict);
  if (cls.rejected.length > 0) return status("rejected", cls.rejected);
  if (cls.changesNeeded.length > 0) return status("changes_pending", cls.changesNeeded);
  if (cls.acceptedCross.length > 0) return status("accepted", cls.acceptedCross);
  return status("none", []);
}

const RUNNING_STATUSES = new Set(["running", "starting", "queued", "preparing", "waiting"]);

export interface Classified {
  readonly running: ReadonlyArray<ReviewRecord>;
  readonly missingVerdict: ReadonlyArray<ReviewRecord>;
  readonly rejected: ReadonlyArray<ReviewRecord>;
  readonly changesNeeded: ReadonlyArray<ReviewRecord>;
  readonly acceptedCross: ReadonlyArray<ReviewRecord>;
  readonly acceptedSame: ReadonlyArray<ReviewRecord>;
  readonly crossCompleted: ReadonlyArray<ReviewRecord>;
  /** Every record whose reviewer and dispatching run are known, different families. */
  readonly cross: ReadonlyArray<ReviewRecord>;
}

export const reviewerFamily = (record: ReviewRecord) =>
  familyOf(record.provider, record.providerInstanceId, record.model);

export const isCrossFamily = (record: ReviewRecord) => {
  const reviewer = reviewerFamily(record);
  const parent = record.parentRun;
  const author =
    parent === null ? null : familyOf(parent.provider, parent.providerInstanceId, parent.model);
  return reviewer !== null && author !== null && reviewer !== author;
};

export function classifyRecords(records: ReadonlyArray<ReviewRecord>): Classified {
  const out = {
    running: [] as Array<ReviewRecord>,
    missingVerdict: [] as Array<ReviewRecord>,
    rejected: [] as Array<ReviewRecord>,
    changesNeeded: [] as Array<ReviewRecord>,
    acceptedCross: [] as Array<ReviewRecord>,
    acceptedSame: [] as Array<ReviewRecord>,
    crossCompleted: [] as Array<ReviewRecord>,
    cross: [] as Array<ReviewRecord>,
  };
  for (const record of records) {
    const status = (record.status || "").toLowerCase();
    const cross = isCrossFamily(record);
    if (cross) out.cross.push(record);
    if (status !== "completed" && status !== "done") {
      (RUNNING_STATUSES.has(status) ? out.running : out.missingVerdict).push(record);
      continue;
    }
    const verdict = parseVerdict(record.assistantText || "");
    if (verdict === null) {
      out.missingVerdict.push(record);
      continue;
    }
    if (cross) out.crossCompleted.push(record);
    if (verdict === "REJECT") out.rejected.push(record);
    else if (verdict === "ACCEPT WITH CHANGES") out.changesNeeded.push(record);
    else (cross ? out.acceptedCross : out.acceptedSame).push(record);
  }
  return out;
}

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
  /** Families of the accepting cross-family reviewers, for READY and SPLIT. */
  readonly families: ReadonlyArray<Family>;
}

export type ReviewLookup = (
  sha256: string,
) => Effect.Effect<ReadonlyArray<ReviewRecord>, ProposalGateDbError>;

const ids = (records: ReadonlyArray<ReviewRecord>) => records.map((record) => record.threadId);
const uniqueFamilies = (records: ReadonlyArray<ReviewRecord>) => [
  ...new Set(records.flatMap((record) => reviewerFamily(record) ?? [])),
];

/** `proposal_gate.py check` on a draft's bytes. Never fails: an unreadable database is DB_UNAVAILABLE. */
export const checkDraftBytes = (
  bytes: Uint8Array,
  lookup: ReviewLookup,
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
  return checkDraftText(raw, lookup);
};

export const checkDraftText: (raw: string, lookup: ReviewLookup) => Effect.Effect<GateResult> =
  Effect.fn("ProposalGate.checkDraftText")(function* (raw: string, lookup: ReviewLookup) {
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
      reviewThreadIds: ids(records),
      families: [],
    });
    if (error !== null) {
      return blocked(
        error,
        `BLOCKED: ${error} ${DASH} Do not place any \`## \` heading after \`## Review History\`.`,
      );
    }
    if (!summary.ok)
      return blocked("MISSING_SUMMARY", `BLOCKED: MISSING_SUMMARY ${DASH} ${summary.message}`);

    const unavailable = (cause: ProposalGateDbError) =>
      blocked("DB_UNAVAILABLE", `BLOCKED: DB_UNAVAILABLE ${DASH} ${cause.message}`);
    const records = yield* lookup(sha).pipe(Effect.result);
    if (records._tag === "Failure") return unavailable(records.failure);
    if (records.success.length === 0) {
      return blocked(
        "NO_REVIEW",
        `BLOCKED: NO_REVIEW ${DASH} No delegated review child found for PROPOSAL_SHA256 ${sha}. ` +
          "Run `proposal_gate.py brief <draft>` and dispatch a cross-family review.",
      );
    }
    const cls = classifyRecords(records.success);
    if (cls.running.length > 0) {
      return blocked(
        "REVIEW_RUNNING",
        `BLOCKED: REVIEW_RUNNING ${DASH} Wait for running review(s): ${ids(cls.running).join(",")}`,
        cls.running,
      );
    }
    if (cls.missingVerdict.length > 0) {
      return blocked(
        "MISSING_VERDICT_LINE",
        `BLOCKED: MISSING_VERDICT_LINE ${DASH} Completed/stopped review(s) ${ids(cls.missingVerdict).join(",")} lack a standalone \`VERDICT:\` line. ` +
          "Way out: edit the draft, re-hash with `proposal_gate.py brief <draft>`, and run a fresh review.",
        cls.missingVerdict,
      );
    }

    const splitSection = extractSection(body, "Split positions");
    if (
      cls.crossCompleted.length > 0 &&
      (cls.rejected.length > 0 || cls.changesNeeded.length > 0) &&
      splitSection &&
      codePoints(splitSection.replace(PY_SPACE_RUN, "")) >= MIN_RECAP_CHARS
    ) {
      const priorHashes = [
        ...new Set([...splitSection.matchAll(SHA64_RE)].map((match) => match[1]!)),
      ].filter((hash) => hash !== sha);
      const priorRecords: Array<ReviewRecord> = [];
      let priorRounds = 0;
      for (const hash of priorHashes) {
        const prior = yield* lookup(hash).pipe(Effect.result);
        if (prior._tag === "Failure") return unavailable(prior.failure);
        const priorCls = classifyRecords(prior.success);
        if (priorCls.crossCompleted.length > 0) {
          priorRounds += 1;
          priorRecords.push(...priorCls.crossCompleted);
        }
      }
      if (priorRounds >= 1) {
        const all = [...new Set([...ids(priorRecords), ...ids(cls.crossCompleted)])];
        return {
          ...base,
          code: "SPLIT" as const,
          ok: true,
          exitCode: 0,
          line: `GATE_STAMP: SPLIT sha256=${sha.slice(0, 12)} reviews=${all.join(",")}`,
          reviewThreadIds: all,
          families: uniqueFamilies([...priorRecords, ...cls.crossCompleted]),
        } satisfies GateResult;
      }
    }

    if (cls.rejected.length > 0) {
      return blocked(
        "REVIEW_REJECTED",
        `BLOCKED: REVIEW_REJECTED ${DASH} Review(s) ${ids(cls.rejected).join(",")} returned VERDICT: REJECT. ` +
          "Revise the draft, re-run `proposal_gate.py brief <draft>`, and run Round 2 (or add `## Split positions` after Round 2).",
        cls.rejected,
      );
    }
    if (cls.changesNeeded.length > 0) {
      return blocked(
        "CHANGES_NEED_CONFIRMATION",
        `BLOCKED: CHANGES_NEED_CONFIRMATION ${DASH} Review(s) ${ids(cls.changesNeeded).join(",")} returned VERDICT: ACCEPT WITH CHANGES. ` +
          "Adopt the changes and run `proposal_gate.py brief <new-draft> --confirm <old-draft>` for cross-family confirmation.",
        cls.changesNeeded,
      );
    }
    if (cls.acceptedCross.length > 0) {
      return {
        ...base,
        code: "READY" as const,
        ok: true,
        exitCode: 0,
        line: `GATE_STAMP: READY sha256=${sha.slice(0, 12)} review=${ids(cls.acceptedCross).join(",")}`,
        reviewThreadIds: ids(cls.acceptedCross),
        families: uniqueFamilies(cls.acceptedCross),
      } satisfies GateResult;
    }
    if (cls.acceptedSame.length > 0) {
      return blocked(
        "SAME_FAMILY",
        `BLOCKED: SAME_FAMILY ${DASH} Matching review(s) ${ids(cls.acceptedSame).join(",")} ran on the same model family as the dispatching run.`,
        cls.acceptedSame,
      );
    }
    return blocked(
      "NO_REVIEW",
      `BLOCKED: NO_REVIEW ${DASH} No qualifying cross-family review found for PROPOSAL_SHA256 ${sha}.`,
    );
  });
