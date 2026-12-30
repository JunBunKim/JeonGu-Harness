// oxlint-disable effecttsgo/node-builtin-import -- runs hardened read-only git via execFile, native realpath containment, and synchronous SHA-256 hashing.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpGitReviewInput,
} from "@t3tools/contracts/orchestratorMcp";
import { collapseCarriageReturns } from "@t3tools/shared/carriageReturn";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isSamePath, type ReviewTarget } from "../jeongu/reviewTransfer.ts";
import {
  checkNonWeakeningTestDiff,
  findTestBloat,
  listAddedPaths,
  type TestDiffViolation,
} from "../jeongu/testDiffGuard.ts";
import { normalizeText, SERVER_BRIEF_HEADER_RE } from "../orchestration-v2/ProposalGate.ts";
import { readProposalDraft } from "../proposal/ProposalDraft.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { JUDGE_RETHINK, premiseCheckOf } from "./delegatedTaskModes.ts";

const ALLOWED_GIT_REVIEW_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "baseSha",
  "headSha",
  "finishLinePath",
  "pickupPath",
  "baseRecord",
  "round",
  "priorReview",
]);

const EXPLICIT_SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const ANCHOR_FORBIDDEN_RE = /[\r\n\0\u2028\u2029]/u;
const MAX_ANCHOR_REF_CHARS = 320;
const MAX_ANCHOR_REF_TOKENS = 8;
const NETWORK_OR_DEVICE_RE = /^(?:[\\/]{2})/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const SAFE_ARG_RE = /^[A-Za-z0-9_./:\\-]+$/u;
const RESERVED_BRIEF_SOURCE_RE = /(?:^|[\r\n\u2028\u2029])[ \t]*BRIEF_SOURCE[ \t]*:/iu;
const RESERVED_PRE_REVIEW_RE = /(?:^|[\r\n\u2028\u2029])[ \t]*PRE_REVIEW_CHECK[ \t]*:/iu;
const DEFAULT_PRE_REVIEW_TIMEOUT_MS = 40_000;
const MAX_PRE_REVIEW_TIMEOUT_MS = 45_000;
const MAX_PRE_REVIEW_CAPTURE_BYTES = 512 * 1024;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAG_RE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAG_RE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;
const PROTECTED_CATEGORIES = [
  {
    name: "test-or-verifier",
    segments: new Set("tests test __tests__ testkit fixtures evals checks probes".split(" ")),
    file: /(?:\.(?:test|spec)\.[^/]+$|\.(?:story|e2e)\.ts$|\.snap$|\.tla$|^test_.*\.py$|_test\.(?:py|go)$|-probe-.*\.mjs$|-check.*\.mjs$)/i,
  },
  {
    name: "config-or-build",
    segments: new Set(".github .vite-hooks patches oxlint-plugin-t3code".split(" ")),
    file: /^(?:\.?oxlint|\.?eslint|\.?prettier|tsconfig.*\.json$|\.?vitest|vite\.config\.|knip\.json|package\.json$|pnpm-workspace\.yaml$|\.pnpmfile\.cjs$)/i,
    script: /^(?:check|verify|release-smoke|build-desktop-artifact)/i,
  },
  {
    name: "instruction-or-safety",
    segments: new Set(".claude .codex .agents skills".split(" ")),
    file: /^(?:(?:agents|claude|gemini)\.md$|(?:proposalgate|dispatchpolicy|codexadapterv2|claudeadapterv2)\.ts$|mcphttpserver|antigravity)/i,
  },
];
const LOCKFILE_NAMES = new Set(
  "pnpm-lock.yaml package-lock.json yarn.lock bun.lock bun.lockb cargo.lock poetry.lock uv.lock".split(
    " ",
  ),
);
const MAX_SLICE_LOC = 400;
const ADDED_SUPPRESSION_RE =
  /(?:^|[\s/*#])(?:oxlint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error)\b/u;
const DEFERRAL_CUE_RE = /\b(?:workaround|quick[- ]fix|for now|temporary)\b/iu;
const INLINE_COMMENT_RE = /(?:^|[\s;,)\]}])(\/\/.*|\/\*.*)/u;
const MAX_CALLOUT_FILES = 5;

function invalidRequest(message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

/** True when caller-supplied task prose tries to smuggle a reserved `BRIEF_SOURCE:` header line. */
export function containsReservedBriefSourceHeader(task: string): boolean {
  return RESERVED_BRIEF_SOURCE_RE.test(task.replace(/^\ufeff+/u, ""));
}

/** True when caller-supplied task prose tries to smuggle a reserved `PRE_REVIEW_CHECK:` header line. */
export function containsReservedPreReviewHeader(task: string): boolean {
  return RESERVED_PRE_REVIEW_RE.test(task.replace(/^\ufeff+/u, ""));
}

const OUTPUT_TRUNCATED_MARKER = "\n... (output truncated)\n";

function isSplitSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function truncateHeadTail(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  if (maxChars <= 0) return "";
  const withMarker = maxChars > OUTPUT_TRUNCATED_MARKER.length;
  const budget = withMarker ? maxChars - OUTPUT_TRUNCATED_MARKER.length : maxChars;
  const headBudget = Math.floor(budget / 3);
  const tailBudget = budget - headBudget;
  const headEnd = isSplitSurrogatePair(body, headBudget) ? headBudget - 1 : headBudget;
  const rawTailStart = body.length - tailBudget;
  const tailStart = isSplitSurrogatePair(body, rawTailStart) ? rawTailStart + 1 : rawTailStart;
  const marker = withMarker ? OUTPUT_TRUNCATED_MARKER : "";
  return `${body.slice(0, headEnd)}${marker}${body.slice(tailStart)}`;
}

export function compactPreReviewOutput(output: string, maxLines = 40, maxChars = 4000): string {
  const raw = collapseCarriageReturns(output).trimEnd().split("\n");
  const first = raw.findIndex((line) => line.trim() !== "");
  const lines = first >= 0 ? raw.slice(first) : [];
  let body = lines.join("\n");
  if (lines.length > maxLines) {
    const clean = lines.map((line) => line.replace(ANSI_ESCAPE_RE, ""));
    let diag = clean.findIndex((line) => PRIMARY_DIAG_RE.test(line));
    if (diag < 0) diag = clean.findIndex((line) => FALLBACK_DIAG_RE.test(line));
    if (diag >= 0) {
      const start = Math.min(Math.max(0, diag - 2), lines.length - maxLines);
      const end = Math.min(lines.length, start + maxLines);
      body = [
        ...(start > 0 ? [`... (${start} earlier lines omitted)`] : []),
        ...lines.slice(start, end),
        ...(end < lines.length ? [`... (${lines.length - end} more lines omitted)`] : []),
      ].join("\n");
    } else {
      const head = Math.floor(maxLines / 2);
      body = [
        ...lines.slice(0, head),
        `... (${lines.length - maxLines} lines omitted)`,
        ...lines.slice(lines.length - (maxLines - head)),
      ].join("\n");
    }
  }
  return truncateHeadTail(body, maxChars);
}

function summarizeNameStatus(nameStatusZ: string) {
  const tokens = nameStatusZ.split("\0");
  const flagged = PROTECTED_CATEGORIES.map(({ name }) => ({ name, paths: new Set<string>() }));
  let changedFiles = 0;
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++] ?? "";
    if (!status) continue;
    changedFiles += 1;
    const candidates = [tokens[i++]];
    if ((status.startsWith("R") || status.startsWith("C")) && i < tokens.length) {
      candidates.push(tokens[i++]);
    }
    for (const rel of candidates) {
      // Git allows line breaks in file names, which would otherwise forge brief header lines.
      const norm = (rel ?? "")
        .replace(/[\p{Cc}\u2028\u2029]/gu, "?")
        .replaceAll("\\", "/")
        .replace(/^\/+|\/+$/g, "");
      if (!norm) continue;
      const parts = norm.toLowerCase().split("/");
      const base = parts[parts.length - 1] ?? "";
      const inScripts = parts[parts.length - 2] === "scripts";
      PROTECTED_CATEGORIES.forEach(({ segments, file, script }, index) => {
        if (
          parts.slice(0, -1).some((seg) => segments.has(seg)) ||
          file.test(base) ||
          (inScripts && script?.test(base))
        ) {
          flagged[index]!.paths.add(norm);
        }
      });
    }
  }
  return { changedFiles, flagged: flagged.filter(({ paths }) => paths.size > 0) };
}

function sumNumstat(numstatZ: string) {
  const tokens = numstatZ.split("\0");
  let locAdded = 0;
  let locDeleted = 0;
  let nonLockfileLoc = 0;
  for (let i = 0; i < tokens.length;) {
    const entry = /^(\d+|-)\t(\d+|-)\t(.*)$/su.exec(tokens[i++] ?? "");
    if (entry === null) continue;
    let path = entry[3]!;
    if (path === "") {
      // With -z, a rename leaves this path empty and sends the old and new paths as two more tokens.
      path = tokens[i + 1] ?? "";
      i += 2;
    }
    const added = Number(entry[1]) || 0;
    const deleted = Number(entry[2]) || 0;
    locAdded += added;
    locDeleted += deleted;
    if (!LOCKFILE_NAMES.has(NodePath.posix.basename(path).toLowerCase())) {
      nonLockfileLoc += added + deleted;
    }
  }
  return { locAdded, locDeleted, nonLockfileLoc };
}

function buildDiffGuardHeader(
  { changedFiles, flagged }: ReturnType<typeof summarizeNameStatus>,
  numstatZ: string | undefined,
): string {
  const parts = [`changed_files=${changedFiles}`];
  if (numstatZ === undefined) {
    parts.push("loc=unavailable");
  } else {
    const { locAdded, locDeleted, nonLockfileLoc } = sumNumstat(numstatZ);
    parts.push(
      `loc_added=${locAdded}`,
      `loc_deleted=${locDeleted}`,
      `non_lockfile_loc=${nonLockfileLoc}`,
    );
    if (nonLockfileLoc > MAX_SLICE_LOC) parts.push(`slice_size_advisory=exceeds ${MAX_SLICE_LOC}`);
  }
  const protectedPaths = flagged.map(
    ({ name, paths }) => `${name}: ${[...paths].sort().join(", ")}`,
  );
  parts.push(`protected_paths=${protectedPaths.join(" | ") || "none"}`);
  return `DIFF_GUARD: ${parts.join("; ")}`;
}

function findAddedNonDocsMarkdown(nameStatusZ: string): Array<string> {
  return listAddedPaths(nameStatusZ).filter((path) => {
    const lower = path.toLowerCase();
    return lower.endsWith(".md") && !lower.startsWith("docs/");
  });
}

function extractCommentText(line: string): string | undefined {
  const trimmed = line.trim();
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#")
  ) {
    return trimmed;
  }
  return INLINE_COMMENT_RE.exec(line)?.[1];
}

function formatCalloutFileList(files: ReadonlySet<string>): string {
  const sorted = [...files].sort();
  return sorted.length <= MAX_CALLOUT_FILES
    ? sorted.join(", ")
    : `${sorted.slice(0, MAX_CALLOUT_FILES).join(", ")}, +${sorted.length - MAX_CALLOUT_FILES} more`;
}

function buildReviewCalloutsHeader(
  nameStatusZ: string,
  unifiedDiff: string | undefined,
  testDiffViolations: ReadonlyArray<TestDiffViolation>,
): string | undefined {
  const addedNonDocsMd = findAddedNonDocsMarkdown(nameStatusZ);
  const parts: Array<string> = [];
  if (addedNonDocsMd.length > 0) {
    parts.push(`added_non_docs_md=${formatCalloutFileList(new Set(addedNonDocsMd))}`);
  }
  if (unifiedDiff === undefined) parts.push("diff_scan=unavailable");
  const { addedTestFiles, testLocHeavy } = findTestBloat(nameStatusZ, unifiedDiff ?? "");
  if (addedTestFiles.length > 0) {
    parts.push(`added_test_files=${formatCalloutFileList(new Set(addedTestFiles))}`);
  }
  if (testLocHeavy !== undefined) {
    parts.push(`test_loc_heavy=+${testLocHeavy.testAdded} test vs +${testLocHeavy.prodAdded} prod`);
  }
  if (unifiedDiff === undefined) {
    return `REVIEW_CALLOUTS: ${parts.join("; ")}`;
  }

  const suppressionFiles = new Set<string>();
  const deferralFiles = new Set<string>();
  let suppressionCount = 0;
  let deferralCount = 0;
  let currentFile: string | undefined;
  let inHunk = false;

  for (const rawLine of unifiedDiff.split(/\r?\n/u)) {
    if (rawLine.startsWith("diff --git ")) {
      inHunk = false;
      currentFile = undefined;
      continue;
    }
    if (!inHunk && rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).replace(/\t.*$/u, "").replaceAll("\\", "/");
      continue;
    }
    if (!inHunk && rawLine.startsWith("+++ ")) {
      currentFile = undefined;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentFile || !rawLine.startsWith("+")) continue;
    const addedLine = rawLine.slice(1);
    if (ADDED_SUPPRESSION_RE.test(addedLine)) {
      suppressionCount += 1;
      suppressionFiles.add(currentFile);
    }
    if (!currentFile.toLowerCase().endsWith(".md")) {
      const commentText = extractCommentText(addedLine);
      if (commentText !== undefined && DEFERRAL_CUE_RE.test(commentText)) {
        deferralCount += 1;
        deferralFiles.add(currentFile);
      }
    }
  }

  if (suppressionCount > 0) {
    parts.push(
      `added_suppressions=${suppressionCount} (${formatCalloutFileList(suppressionFiles)})`,
    );
  }
  if (deferralCount > 0) {
    parts.push(
      `added_deferral_comments=${deferralCount} (${formatCalloutFileList(deferralFiles)})`,
    );
  }
  if (testDiffViolations.length > 0) {
    const violationTags = new Set(testDiffViolations.map((v) => `${v.kind}@${v.file}`));
    parts.push(
      `test_diff_violations=${testDiffViolations.length} (${formatCalloutFileList(violationTags)})`,
    );
  }
  return parts.length > 0 ? `REVIEW_CALLOUTS: ${parts.join("; ")}` : undefined;
}

function killProcessTree(child: NodeChildProcess.ChildProcess, isWin: boolean): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (isWin) {
    const tk = NodeChildProcess.spawn(
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true },
    );
    tk.once("error", () => child.kill());
    tk.once("exit", (code) => {
      if (code !== 0) child.kill();
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

const runPreReviewScript = Effect.fn("gitReviewBrief.runPreReviewScript")(function* (
  cwd: string,
  script: PreReviewScript,
  timeoutMs: number,
  isWin: boolean,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  let capturedBytes = 0;
  let truncated = false;
  const chunks: Array<string> = [];
  const appendChunk = (chunk: Buffer) => {
    if (capturedBytes >= MAX_PRE_REVIEW_CAPTURE_BYTES) {
      truncated = true;
      return;
    }
    const slice = chunk.subarray(0, MAX_PRE_REVIEW_CAPTURE_BYTES - capturedBytes);
    if (slice.length < chunk.length) truncated = true;
    capturedBytes += slice.length;
    chunks.push(slice.toString("utf8"));
  };
  const spawnEffect = Effect.callback<number>((resume) => {
    const child = NodeChildProcess.spawn(script.command, {
      cwd,
      shell: true,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, T3CODE_PROJECT_ROOT: cwd, T3CODE_WORKTREE_PATH: cwd },
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(code));
    };
    child.once("error", (err) => {
      chunks.push(err.message);
      finish(1);
    });
    child.once("close", (code) => finish(code ?? 1));
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        killProcessTree(child, isWin);
      }
    });
  });
  const outcome = yield* spawnEffect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
  const finishedAt = yield* Clock.currentTimeMillis;
  const output = chunks.join("") + (truncated ? "\n... (capture limit reached)" : "");
  return {
    code: Option.getOrElse(outcome, () => 1),
    timedOut: Option.isNone(outcome),
    output,
    durationMs: Math.max(0, finishedAt - startedAt),
  };
});

function quoteArg(value: string): string {
  if (value.length > 0 && SAFE_ARG_RE.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function validateAnchorRef(
  value: string | undefined,
  fieldName: string,
): Effect.Effect<string, OrchestratorMcpFailure> {
  if (value === undefined) {
    return Effect.fail(invalidRequest(`Missing required ${fieldName} anchor reference.`));
  }
  if (ANCHOR_FORBIDDEN_RE.test(value)) {
    return Effect.fail(
      invalidRequest(`${fieldName} must be a single line with no line breaks or NUL characters.`),
    );
  }
  const cleaned = value.trim();
  if (cleaned.length === 0) {
    return Effect.fail(invalidRequest(`${fieldName} must be non-empty.`));
  }
  if (cleaned.length > MAX_ANCHOR_REF_CHARS) {
    return Effect.fail(
      invalidRequest(
        `${fieldName} exceeds ${MAX_ANCHOR_REF_CHARS} characters (${cleaned.length}).`,
      ),
    );
  }
  const tokens = cleaned.split(/\s+/u);
  if (tokens.length > MAX_ANCHOR_REF_TOKENS) {
    return Effect.fail(
      invalidRequest(
        `${fieldName} exceeds ${MAX_ANCHOR_REF_TOKENS} whitespace-separated tokens (${tokens.length}).`,
      ),
    );
  }
  return Effect.succeed(cleaned);
}

function tryRealpathNative(targetPath: string): string | null {
  try {
    return NodeFS.realpathSync.native(targetPath);
  } catch {
    return null;
  }
}

function tryResolveDirectoryRealpath(
  targetPath: string,
):
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: "not_directory" | "unreadable" } {
  try {
    const stat = NodeFS.statSync(targetPath);
    if (!stat.isDirectory()) {
      return { ok: false, reason: "not_directory" };
    }
    return { ok: true, realPath: NodeFS.realpathSync.native(targetPath) };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

function isWithinRealRoots(
  candidateRealPath: string,
  realRoots: ReadonlyArray<string>,
  isWin: boolean,
): boolean {
  const normCandidate = isWin ? candidateRealPath.toLowerCase() : candidateRealPath;
  return realRoots.some((root) => {
    const normRoot = isWin ? root.toLowerCase() : root;
    const relative = NodePath.relative(normRoot, normCandidate);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${NodePath.sep}`) &&
        !relative.startsWith("../") &&
        !NodePath.isAbsolute(relative))
    );
  });
}

function spawnGitRo(
  env: NodeJS.ProcessEnv,
  cwd: string,
  args: ReadonlyArray<string>,
  input: string,
): Effect.Effect<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return Effect.callback((resume) => {
    const fullArgs = [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=",
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.external=",
      "-C",
      cwd,
      ...args,
    ];
    const child = NodeChildProcess.execFile(
      "git",
      fullArgs,
      {
        env,
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ code: 0, stdout, stderr }));
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        resume(
          Effect.succeed({
            code: exitCode,
            stdout: stdout ?? "",
            stderr: stderr || error.message,
          }),
        );
      },
    );
    // Git may exit before it reads this. Its exit code then says why.
    child.stdin?.on("error", () => undefined).end(input);
  });
}

export const execGitRo = (cwd: string, args: ReadonlyArray<string>, input = "") =>
  Effect.flatMap(HostProcess.Platform, (platform) => {
    const env = { ...process.env, ...unsetInheritedRepositoryEnv(process.env, platform) };
    // A graft file gives commits other parents.
    const own = { GIT_GRAFT_FILE: undefined, GIT_OPTIONAL_LOCKS: "0" };
    return spawnGitRo({ ...env, ...own }, cwd, args, input);
  });

/** The folder that every work copy of a repository shares, or null when nothing can tell. */
export const gitCommonDirOf = (cwd: string) =>
  execGitRo(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
    Effect.map(({ code, stdout }) => {
      const real = code === 0 ? tryRealpathNative(stdout.trim()) : null;
      return real === null || NETWORK_OR_DEVICE_RE.test(real) ? null : real;
    }),
  );

/** Git's own word for it: a failed `rev-parse HEAD` can also be a timeout or an unreadable repository. */
export const hasNoCommits = (cwd: string) =>
  execGitRo(cwd, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"]).pipe(
    Effect.map(({ code, stdout }) => code === 0 && stdout.startsWith("# branch.oid (initial)\n")),
  );

export interface PreReviewScript {
  readonly id: string;
  readonly name: string;
  readonly command: string;
}

export interface ResolveGitReviewOptions {
  readonly extraWorktreeRoots?: ReadonlyArray<string> | undefined;
  /** Reviews handed to this thread: each opens its one checkout and its one anchor file. */
  readonly inherited?: ReadonlyArray<Pick<ReviewTarget, "checkout" | "anchorPath">> | undefined;
  readonly projectWorkspaceRoot?: string | undefined;
}

export interface AssembleGitReviewBriefOptions {
  readonly guardScriptPath?: string | undefined;
  readonly preReviewScripts?: ReadonlyArray<PreReviewScript> | undefined;
  readonly preReviewTimeoutMs?: number | undefined;
  readonly priorVerdicts?: string | undefined;
}

export interface ResolvedGitReview extends ReviewTarget {
  readonly repoRoot: string;
  readonly gitCommonDir: string | null;
  readonly nameStatusZ: string;
  readonly baseRecord: string;
  readonly round: 1 | 2;
  readonly priorReview: string | undefined;
  /** Names the premise check the anchor states, so a copy of it under another path is no new one. */
  readonly rethink: string | undefined;
  /** The checkout is this thread's own or a worker's, not one that was only handed to it. */
  readonly direct: boolean;
}

/**
 * Validates a structured `gitReview` request against the calling thread's allowed workspace roots
 * and hardened read-only git state. Runs no project script, so authority can be checked in between.
 */
export const resolveGitReview = Effect.fn("gitReviewBrief.resolve")(function* (
  input: OrchestratorMcpGitReviewInput,
  allowedRoots: ReadonlyArray<string>,
  options?: ResolveGitReviewOptions,
) {
  const unknownKeys = Object.keys(input).filter((key) => !ALLOWED_GIT_REVIEW_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return yield* invalidRequest(`gitReview contains unsupported keys: ${unknownKeys.join(", ")}.`);
  }

  if (allowedRoots.length === 0) {
    return yield* invalidRequest(
      "This thread has no workspace folder, so no gitReview paths can be accepted.",
    );
  }
  const realRoots: Array<string> = [];
  for (const root of allowedRoots) {
    const real = tryRealpathNative(root);
    if (real !== null && !NETWORK_OR_DEVICE_RE.test(real)) {
      realRoots.push(real);
    }
  }
  if (realRoots.length === 0) {
    return yield* invalidRequest(
      "This thread has no readable workspace folder, so no gitReview paths can be accepted.",
    );
  }
  const toRealRoots = (roots: ReadonlyArray<string>) =>
    roots
      .map((root) => tryRealpathNative(root))
      .filter((real): real is string => real !== null && !NETWORK_OR_DEVICE_RE.test(real));
  const childRealRoots = toRealRoots(options?.extraWorktreeRoots ?? []);
  const inherited = options?.inherited ?? [];
  const extraRealRoots = [
    ...childRealRoots,
    ...toRealRoots(inherited.map((review) => review.checkout)),
  ];

  if (!EXPLICIT_SHA_RE.test(input.baseSha)) {
    return yield* invalidRequest(
      `gitReview.baseSha must be an explicit 7-40 hex commit SHA, got: \`${input.baseSha}\`.`,
    );
  }
  if (input.headSha !== undefined && !EXPLICIT_SHA_RE.test(input.headSha)) {
    return yield* invalidRequest(
      `gitReview.headSha must be an explicit 7-40 hex commit SHA, got: \`${input.headSha}\`.`,
    );
  }

  const hasFinishLine = input.finishLinePath !== undefined;
  const hasPickup = input.pickupPath !== undefined;
  if (hasFinishLine === hasPickup) {
    return yield* invalidRequest("gitReview requires exactly one of finishLinePath or pickupPath.");
  }

  const round = input.round ?? 1;
  if (round !== 1 && round !== 2) {
    return yield* invalidRequest(`gitReview.round must be 1 or 2, got: ${String(round)}.`);
  }
  if (round === 1 && input.priorReview !== undefined) {
    return yield* invalidRequest("gitReview.priorReview is only allowed with round 2.");
  }

  const cleanBaseRecord = yield* validateAnchorRef(input.baseRecord, "baseRecord");
  const cleanPriorReview =
    round === 2 ? yield* validateAnchorRef(input.priorReview, "priorReview") : undefined;

  if (ANCHOR_FORBIDDEN_RE.test(input.repo)) {
    return yield* invalidRequest("gitReview.repo contains forbidden control characters.");
  }
  if (NETWORK_OR_DEVICE_RE.test(input.repo)) {
    return yield* invalidRequest("gitReview.repo must not be a UNC or Windows device path.");
  }
  const platform = yield* HostProcess.Platform;
  const isWin = platform === "win32";
  if (isWin ? !WINDOWS_DRIVE_RE.test(input.repo) : !NodePath.isAbsolute(input.repo)) {
    return yield* invalidRequest("gitReview.repo must be an absolute path.");
  }

  const repoStat = tryResolveDirectoryRealpath(input.repo);
  if (!repoStat.ok) {
    return yield* invalidRequest(
      repoStat.reason === "not_directory"
        ? `gitReview.repo is not a directory: ${input.repo}`
        : `gitReview.repo does not exist or is unreadable: ${input.repo}`,
    );
  }
  const repoRealPath = repoStat.realPath;
  const repoInAllowedRoots = isWithinRealRoots(repoRealPath, realRoots, isWin);
  const repoInExtraRoots =
    !repoInAllowedRoots && isWithinRealRoots(repoRealPath, extraRealRoots, isWin);
  if (NETWORK_OR_DEVICE_RE.test(repoRealPath) || (!repoInAllowedRoots && !repoInExtraRoots)) {
    return yield* invalidRequest("gitReview.repo resolves outside this thread's workspace roots.");
  }

  const anchorRaw = hasFinishLine ? input.finishLinePath! : input.pickupPath!;
  if (ANCHOR_FORBIDDEN_RE.test(anchorRaw)) {
    return yield* invalidRequest("gitReview anchor path contains forbidden control characters.");
  }
  const anchorRequested = tryRealpathNative(anchorRaw);
  const anchorRoots =
    anchorRequested !== null &&
    inherited.some((review) => isSamePath(review.anchorPath, anchorRequested))
      ? [...allowedRoots, NodePath.dirname(anchorRequested)]
      : allowedRoots;
  const anchor = yield* readProposalDraft(anchorRaw, anchorRoots).pipe(
    Effect.provide(NodeServices.layer),
    Effect.mapError((error) => invalidRequest(error.message)),
  );
  const anchorSha = NodeCrypto.createHash("sha256").update(anchor.bytes).digest("hex");
  const anchorResolved = tryRealpathNative(anchor.realPath) ?? anchor.realPath;
  const premiseCheck = premiseCheckOf(normalizeText(anchor.text));

  const topRes = yield* execGitRo(repoRealPath, ["rev-parse", "--show-toplevel"]);
  const insideRes = yield* execGitRo(repoRealPath, ["rev-parse", "--is-inside-work-tree"]);
  const repoRoot = topRes.stdout.trim();
  if (
    topRes.code !== 0 ||
    insideRes.code !== 0 ||
    insideRes.stdout.trim().toLowerCase() !== "true" ||
    repoRoot.length === 0
  ) {
    return yield* invalidRequest(`gitReview.repo is not inside a Git worktree: ${input.repo}`);
  }

  const toplevelRealPath = tryRealpathNative(repoRoot);
  if (toplevelRealPath === null) {
    return yield* invalidRequest("Unable to resolve Git worktree top-level directory.");
  }
  const toplevelInAllowedRoots = isWithinRealRoots(toplevelRealPath, realRoots, isWin);
  const toplevelInExtraRoots =
    !toplevelInAllowedRoots && isWithinRealRoots(toplevelRealPath, extraRealRoots, isWin);
  if (
    NETWORK_OR_DEVICE_RE.test(toplevelRealPath) ||
    (!toplevelInAllowedRoots && !toplevelInExtraRoots)
  ) {
    return yield* invalidRequest(
      "Git worktree top-level directory resolves outside this thread's workspace roots.",
    );
  }
  const gitCommonDir = yield* gitCommonDirOf(toplevelRealPath);
  if (!repoInAllowedRoots || !toplevelInAllowedRoots) {
    const projectRootReal =
      options?.projectWorkspaceRoot !== undefined
        ? options.projectWorkspaceRoot.length > 0
          ? tryRealpathNative(options.projectWorkspaceRoot)
          : null
        : realRoots[0]!;
    if (projectRootReal === null || NETWORK_OR_DEVICE_RE.test(projectRootReal)) {
      return yield* invalidRequest(
        "Unable to resolve project workspace root to verify child worktree Git common directory.",
      );
    }
    const projectCommonDir = yield* gitCommonDirOf(projectRootReal);
    if (
      gitCommonDir === null ||
      projectCommonDir === null ||
      !isSamePath(gitCommonDir, projectCommonDir)
    ) {
      return yield* invalidRequest(
        "Child worktree Git common directory does not match this project's Git repository.",
      );
    }
  }

  const headRes = yield* execGitRo(toplevelRealPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    "HEAD^{commit}",
  ]);
  const headShaResolved = headRes.stdout.trim();
  if (headRes.code !== 0 || headShaResolved.length === 0) {
    return yield* invalidRequest(
      'Repository HEAD has no commits yet. Send this review as `task` with `role: "review"`.',
    );
  }

  const baseRes = yield* execGitRo(toplevelRealPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${input.baseSha}^{commit}`,
  ]);
  const baseShaResolved = baseRes.stdout.trim();
  if (baseRes.code !== 0 || baseShaResolved.length === 0) {
    return yield* invalidRequest(`Cannot resolve gitReview.baseSha commit: ${input.baseSha}`);
  }

  if (
    input.headSha !== undefined &&
    !headShaResolved.toLowerCase().startsWith(input.headSha.toLowerCase())
  ) {
    return yield* invalidRequest(
      `gitReview.headSha (${input.headSha}) does not match current HEAD (${headShaResolved}).`,
    );
  }

  const statusRes = yield* execGitRo(toplevelRealPath, ["status", "--porcelain=v1", "-z"]);
  if (statusRes.code !== 0) {
    return yield* invalidRequest(statusRes.stderr.trim() || "git status failed.");
  }
  if (statusRes.stdout.length > 0) {
    return yield* invalidRequest(
      "Worktree has uncommitted or untracked changes; commit or clean before review.",
    );
  }

  const ancRes = yield* execGitRo(toplevelRealPath, [
    "merge-base",
    "--is-ancestor",
    baseShaResolved,
    headShaResolved,
  ]);
  if (ancRes.code !== 0) {
    return yield* invalidRequest(
      `gitReview.baseSha (${baseShaResolved}) is not an ancestor of HEAD (${headShaResolved}).`,
    );
  }

  const diffRes = yield* execGitRo(toplevelRealPath, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-status",
    "-M",
    "-z",
    `${baseShaResolved}..${headShaResolved}`,
  ]);
  if (diffRes.code !== 0) {
    return yield* invalidRequest(diffRes.stderr.trim() || "git diff --name-status failed.");
  }
  if (diffRes.stdout.split("\0").every((tok) => tok.length === 0)) {
    return yield* invalidRequest(
      `Zero changed files between ${baseShaResolved} and ${headShaResolved}.`,
    );
  }

  return {
    checkout: toplevelRealPath,
    repoRoot,
    gitCommonDir,
    baseSha: baseShaResolved,
    headSha: headShaResolved,
    anchorKind: hasFinishLine ? "finish line" : "pickup",
    anchorPath: anchorResolved,
    anchorSha,
    nameStatusZ: diffRes.stdout,
    baseRecord: cleanBaseRecord,
    round,
    priorReview: cleanPriorReview,
    rethink:
      premiseCheck &&
      NodeCrypto.createHash("sha256").update(premiseCheck).digest("hex").slice(0, 16),
    direct: toplevelInAllowedRoots || isWithinRealRoots(toplevelRealPath, childRealRoots, isWin),
  } satisfies ResolvedGitReview;
});

/**
 * Assembles the anchors-only vertical-slice review brief. Its Git facts are a starting point: the
 * reviewer is told to check them again with plain read-only Git.
 */
export const assembleGitReviewBrief = Effect.fn("gitReviewBrief.assemble")(function* (
  review: ResolvedGitReview,
  options?: AssembleGitReviewBriefOptions,
) {
  const { checkout, repoRoot, baseSha, headSha, anchorKind, anchorPath, anchorSha } = review;
  const isWin = (yield* HostProcess.Platform) === "win32";
  let preReviewSummary:
    | { readonly passedNames: ReadonlyArray<string>; readonly totalDurationMs: number }
    | undefined;
  const preReviewScripts = options?.preReviewScripts ?? [];
  if (preReviewScripts.length > 0) {
    const totalBudgetMs = Math.min(
      Math.max(100, options?.preReviewTimeoutMs ?? DEFAULT_PRE_REVIEW_TIMEOUT_MS),
      MAX_PRE_REVIEW_TIMEOUT_MS,
    );
    const deadline = (yield* Clock.currentTimeMillis) + totalBudgetMs;
    const passedNames: Array<string> = [];
    let totalDurationMs = 0;
    for (const script of preReviewScripts) {
      const remainingMs = deadline - (yield* Clock.currentTimeMillis);
      const safeName = script.name.replace(/[\r\n\0\u2028\u2029]+/gu, " ").trim() || script.id;
      if (remainingMs <= 0) {
        return yield* invalidRequest(
          `Pre-review check "${safeName}" timed out after exceeding the ${totalBudgetMs}ms pre-review budget before starting.`,
        );
      }
      const res = yield* runPreReviewScript(checkout, script, remainingMs, isWin);
      totalDurationMs += res.durationMs;
      if (res.timedOut) {
        const diag = compactPreReviewOutput(res.output);
        return yield* invalidRequest(
          `Pre-review check "${safeName}" timed out after ${remainingMs}ms (process tree killed; reviewer not dispatched).${diag ? `\n${diag}` : ""}`,
        );
      }
      if (res.code !== 0) {
        const diag = compactPreReviewOutput(res.output);
        return yield* invalidRequest(
          `Pre-review check "${safeName}" failed with exit code ${res.code} (reviewer not dispatched).${diag ? `\n${diag}` : ""}`,
        );
      }
      passedNames.push(safeName);
    }
    preReviewSummary = { passedNames, totalDurationMs };
  }

  const patchRes = yield* execGitRo(checkout, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=0",
    `${baseSha}..${headSha}`,
  ]);
  const unifiedDiff = patchRes.code === 0 ? patchRes.stdout : undefined;
  const testDiffViolations =
    unifiedDiff !== undefined ? checkNonWeakeningTestDiff(unifiedDiff).violations : [];

  const numstatRes = yield* execGitRo(checkout, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--numstat",
    "-M",
    "-z",
    `${baseSha}..${headSha}`,
  ]);
  const nameStatus = summarizeNameStatus(review.nameStatusZ);
  const diffGuardHeader = buildDiffGuardHeader(
    nameStatus,
    numstatRes.code === 0 ? numstatRes.stdout : undefined,
  );

  let preReviewHeader: string | undefined;
  if (preReviewSummary !== undefined) {
    const protectedPaths = [
      ...new Set(nameStatus.flagged.flatMap(({ paths }) => [...paths])),
    ].sort();
    const protectedNote =
      protectedPaths.length === 0
        ? "protected_paths_changed: none"
        : `WARNING: protected verifier/test/config paths modified: ${protectedPaths.join(", ")}`;
    const testDiffNote =
      testDiffViolations.length > 0
        ? `; test_diff_guard: WARNING (${testDiffViolations.length} violation(s))`
        : "";
    preReviewHeader = `PRE_REVIEW_CHECK: PASS (scripts: ${preReviewSummary.passedNames.join(", ")}; duration: ${preReviewSummary.totalDurationMs}ms; ${protectedNote}${testDiffNote})`;
  }

  const reviewCalloutsHeader = buildReviewCalloutsHeader(
    review.nameStatusZ,
    unifiedDiff,
    testDiffViolations,
  );

  const envGuardPath: Option.Option<string> = yield* Config.option(
    Config.String("T3_GIT_DIFF_GUARD_PATH"),
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()));
  const guardPath = options?.guardScriptPath || Option.getOrUndefined(envGuardPath);
  const quotedRepo = quoteArg(repoRoot);
  const gitRo = `git --no-pager --no-optional-locks -c core.fsmonitor=false -c core.hooksPath= -c diff.external= -C ${quotedRepo}`;
  const externalGuardStep = guardPath
    ? ` Also run \`py -I -B -X utf8 ${quoteArg(guardPath.replaceAll("\\", "/"))} --repo ${quotedRepo} --base ${baseSha}\` and confirm \`STATUS: OK\`.`
    : "";
  const anchorHeader = anchorKind === "finish line" ? "FINISH_LINE" : "PICKUP";

  const headerLines = [
    "BRIEF_SOURCE: server-assembled",
    ...(preReviewHeader !== undefined ? [preReviewHeader] : []),
    diffGuardHeader,
    ...(reviewCalloutsHeader !== undefined ? [reviewCalloutsHeader] : []),
    `WORKTREE: ${repoRoot}`,
    ...(review.gitCommonDir === null ? [] : [`GIT_COMMON_DIR: ${review.gitCommonDir}`]),
    `BASE_SHA: ${baseSha}`,
    `HEAD_SHA: ${headSha}`,
    `BASE_RECORD: ${review.baseRecord}`,
    `${anchorHeader}_PATH: ${anchorPath}`,
    `${anchorHeader}_SHA256: ${anchorSha}`,
    `REVIEW_ROUND: ${review.round} of 2`,
    ...(review.round === 2 ? [`PRIOR_SLICE_REVIEW: ${review.priorReview}`] : []),
    ...(options?.priorVerdicts !== undefined ? [`PRIOR_VERDICTS: ${options.priorVerdicts}`] : []),
    ...(review.rethink === undefined ? [] : [`RETHINK: ${review.rethink}`]),
  ];
  if (headerLines.some((line) => ANCHOR_FORBIDDEN_RE.test(line))) {
    return yield* invalidRequest("A path or value of this gitReview contains a line break.");
  }
  const bodyLines = [
    "",
    "Read-only cross-family vertical-slice review. Change nothing and start no agents.",
    "Step 1. Verify the Git state yourself instead of trusting the server summary above: " +
      `\`${gitRo} status --porcelain=v1\` prints nothing (clean working tree), ` +
      `\`${gitRo} rev-parse HEAD\` prints \`${headSha}\` (\`HEAD_SHA\`), \`BASE_SHA\` matches \`BASE_RECORD\`, ` +
      `and \`${gitRo} merge-base --is-ancestor ${baseSha} ${headSha}\` exits 0. ` +
      `Then read the actual diff with \`${gitRo} diff --no-ext-diff --no-textconv ${baseSha}..${headSha}\`.${externalGuardStep}`,
    `Step 2. Open \`${anchorPath}\` (verifying its SHA-256 \`${anchorSha}\`). ` +
      `${review.rethink === undefined ? "" : `${JUDGE_RETHINK} `}Audit every flagged ` +
      "test, verifier, config, or instruction diff alongside the implementation: reject both weakened " +
      "checks and bloated, redundant, or implementation-pinned new tests that fail the repo testing keep bar " +
      "(e.g. `docs/internals/15_testing.md`).",
    "",
    `Question: Does ${baseSha}..${headSha} satisfy the anchored ${anchorKind} and clearly improve ` +
      "overall code health (Google review bar: approve once overall code health improves; skip style nits) " +
      "without weakening tests, verifiers, configs, or safety boundaries or adding bloated, redundant, or " +
      "implementation-pinned tests?",
    "Constraints: Read-only review; zero edits, commits, or host installs; put non-blocking suggestions " +
      "under VERDICT: ACCEPT; reserve VERDICT: ACCEPT WITH CHANGES or VERDICT: REJECT for blocking defects.",
    "",
    `Decision format: Record \`BASE_SHA: ${baseSha}\` and \`HEAD_SHA: ${headSha}\` verbatim in your reply ` +
      "and end after a blank line with a standalone final VERDICT line:",
    "VERDICT: ACCEPT",
    "VERDICT: ACCEPT WITH CHANGES",
    "VERDICT: REJECT",
  ];
  return [...headerLines, ...bodyLines].join("\n");
});

/**
 * What a dispatched brief reviewed. Only the server can start a task with this header, so a stored
 * prompt that has it is a review this server assembled.
 */
export function readServerReviewBrief(prompt: string):
  | (Pick<ReviewTarget, "checkout" | "baseSha" | "headSha" | "anchorPath"> & {
      /** The repository it was in. Absent from briefs written before the server recorded it. */
      gitCommonDir: string | undefined;
      round: number;
      rethink: string | undefined;
    })
  | undefined {
  const block = SERVER_BRIEF_HEADER_RE.exec(prompt)?.[1];
  if (block === undefined) return undefined;
  const header = new Map(
    block.split("\n").map((line) => {
      const colon = line.indexOf(": ");
      return [line.slice(0, colon), line.slice(colon + 2)] as const;
    }),
  );
  const checkout = header.get("WORKTREE");
  const baseSha = header.get("BASE_SHA");
  const headSha = header.get("HEAD_SHA");
  const anchorPath = header.get("FINISH_LINE_PATH") ?? header.get("PICKUP_PATH");
  if (!checkout || !baseSha || !headSha || !anchorPath) return undefined;
  return {
    checkout,
    baseSha,
    headSha,
    anchorPath,
    gitCommonDir: header.get("GIT_COMMON_DIR"),
    round: header.get("REVIEW_ROUND")?.startsWith("2") === true ? 2 : 1,
    rethink: header.get("RETHINK"),
  };
}

export const isWithinRoots = Effect.fn("gitReviewBrief.isWithinRoots")(function* (
  realPath: string,
  roots: ReadonlyArray<string>,
) {
  const realRoots = roots.flatMap((root) => tryRealpathNative(root) ?? []);
  return isWithinRealRoots(realPath, realRoots, (yield* HostProcess.Platform) === "win32");
});

export const isAncestorCommit = (cwd: string, ancestor: string, descendant: string) =>
  execGitRo(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
    Effect.map((result) => result.code === 0),
  );
