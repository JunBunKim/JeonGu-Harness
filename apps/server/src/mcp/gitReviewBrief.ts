// oxlint-disable effecttsgo/node-builtin-import -- runs hardened read-only git via execFile, native realpath containment, and synchronous SHA-256 hashing.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OrchestratorMcpFailure, type OrchestratorMcpGitReviewInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readProposalDraft } from "../proposal/ProposalDraft.ts";

export const DEFAULT_GIT_DIFF_GUARD_PATH =
  "C:/Users/junny/Documents/UNIFIED AI DOCUMENTS/T3-memory/_tools/git_diff_guard.py";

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

function invalidRequest(message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

/** True when caller-supplied task prose tries to smuggle a reserved `BRIEF_SOURCE:` header line. */
export function containsReservedBriefSourceHeader(task: string): boolean {
  const normalized = task.replace(/^\ufeff+/u, "");
  return RESERVED_BRIEF_SOURCE_RE.test(normalized);
}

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

function execGitRo(
  cwd: string,
  args: ReadonlyArray<string>,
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
    NodeChildProcess.execFile(
      "git",
      fullArgs,
      {
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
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
  });
}

export interface AssembleGitReviewBriefOptions {
  readonly guardScriptPath?: string | undefined;
}

/**
 * Validates a structured `gitReview` request against the calling thread's allowed workspace roots
 * and hardened read-only git state, then assembles the exact anchors-only vertical-slice review
 * brief matching `_tools/git_diff_guard.py --emit-brief` prefixed with `BRIEF_SOURCE: server-assembled`.
 */
export const assembleGitReviewBrief = Effect.fn("gitReviewBrief.assemble")(function* (
  input: OrchestratorMcpGitReviewInput,
  allowedRoots: ReadonlyArray<string>,
  options?: AssembleGitReviewBriefOptions,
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
  if (
    NETWORK_OR_DEVICE_RE.test(repoRealPath) ||
    !isWithinRealRoots(repoRealPath, realRoots, isWin)
  ) {
    return yield* invalidRequest("gitReview.repo resolves outside this thread's workspace roots.");
  }

  const anchorRaw = hasFinishLine ? input.finishLinePath! : input.pickupPath!;
  if (ANCHOR_FORBIDDEN_RE.test(anchorRaw)) {
    return yield* invalidRequest("gitReview anchor path contains forbidden control characters.");
  }
  const anchor = yield* readProposalDraft(anchorRaw, allowedRoots).pipe(
    Effect.provide(NodeServices.layer),
    Effect.mapError((error) => invalidRequest(error.message)),
  );
  const anchorSha = NodeCrypto.createHash("sha256").update(anchor.bytes).digest("hex");
  const anchorResolved = tryRealpathNative(anchor.realPath) ?? anchor.realPath;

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
  if (
    NETWORK_OR_DEVICE_RE.test(toplevelRealPath) ||
    !isWithinRealRoots(toplevelRealPath, realRoots, isWin)
  ) {
    return yield* invalidRequest(
      "Git worktree top-level directory resolves outside this thread's workspace roots.",
    );
  }

  const headRes = yield* execGitRo(toplevelRealPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    "HEAD^{commit}",
  ]);
  const headShaResolved = headRes.stdout.trim();
  if (headRes.code !== 0 || headShaResolved.length === 0) {
    return yield* invalidRequest("Repository HEAD has no commits yet.");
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

  const envGuardPath: Option.Option<string> = yield* Config.option(
    Config.String("T3_GIT_DIFF_GUARD_PATH"),
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()));
  const rawGuardPath =
    options?.guardScriptPath ?? Option.getOrElse(envGuardPath, () => DEFAULT_GIT_DIFF_GUARD_PATH);
  const guardScript = quoteArg(rawGuardPath.replaceAll("\\", "/"));
  const quotedRepo = quoteArg(repoRoot);
  const anchorKind = hasFinishLine ? "finish line" : "pickup";

  const headerLines = [
    "BRIEF_SOURCE: server-assembled",
    `WORKTREE: ${repoRoot}`,
    `BASE_SHA: ${baseShaResolved}`,
    `HEAD_SHA: ${headShaResolved}`,
    `BASE_RECORD: ${cleanBaseRecord}`,
    `${hasFinishLine ? "FINISH_LINE_PATH" : "PICKUP_PATH"}: ${anchorResolved}`,
    `${hasFinishLine ? "FINISH_LINE_SHA256" : "PICKUP_SHA256"}: ${anchorSha}`,
    `REVIEW_ROUND: ${round} of 2`,
    ...(round === 2 ? [`PRIOR_SLICE_REVIEW: ${cleanPriorReview}`] : []),
  ];
  const bodyLines = [
    "",
    "Read-only cross-family vertical-slice review. Change nothing and start no agents.",
    `Step 1. Run \`py -I -B -X utf8 ${guardScript} --repo ${quotedRepo} --base ${baseShaResolved}\` directly, ` +
      `confirm \`STATUS: OK\`, verify \`BASE_SHA\` matches \`BASE_RECORD\` and \`HEAD_SHA\` matches \`${headShaResolved}\`, ` +
      `and inspect \`git --no-optional-locks -C ${quotedRepo} diff ${baseShaResolved}..${headShaResolved}\` directly.`,
    `Step 2. Open \`${anchorResolved}\` (verifying its SHA-256 \`${anchorSha}\`) and audit every flagged ` +
      "test, verifier, config, or instruction diff alongside the implementation: reject both weakened " +
      "checks and bloated, redundant, or implementation-pinned new tests that fail the repo testing keep bar " +
      "(e.g. `docs/internals/15_testing.md`).",
    "",
    `Question: Does ${baseShaResolved}..${headShaResolved} satisfy the anchored ${anchorKind} and clearly improve ` +
      "overall code health (Google review bar: approve once overall code health improves; skip style nits) " +
      "without weakening tests, verifiers, configs, or safety boundaries or adding bloated, redundant, or " +
      "implementation-pinned tests?",
    "Constraints: Read-only review; zero edits, commits, or host installs; put non-blocking suggestions " +
      "under VERDICT: ACCEPT; reserve VERDICT: ACCEPT WITH CHANGES or VERDICT: REJECT for blocking defects.",
    "",
    `Decision format: Record \`BASE_SHA: ${baseShaResolved}\` and \`HEAD_SHA: ${headShaResolved}\` verbatim in your reply ` +
      "and end after a blank line with a standalone final VERDICT line:",
    "VERDICT: ACCEPT",
    "VERDICT: ACCEPT WITH CHANGES",
    "VERDICT: REJECT",
  ];
  return [...headerLines, ...bodyLines].join("\n");
});
