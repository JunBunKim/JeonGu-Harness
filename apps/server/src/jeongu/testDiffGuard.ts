export type TestDiffViolationKind =
  | "test_skipped_or_focused"
  | "test_case_removed"
  | "matcher_weakened"
  | "assertion_removed";

export interface TestDiffViolation {
  readonly kind: TestDiffViolationKind;
  readonly file: string;
  readonly hunkHeader: string;
  readonly line?: string;
  readonly message: string;
}

export interface TestDiffGuardResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<TestDiffViolation>;
  readonly additiveOnly: boolean;
  readonly auditedFiles: ReadonlyArray<string>;
}

export interface PostMergeCommitRecord {
  readonly sha: string;
  readonly timestampMs: number;
  readonly subject: string;
  readonly files: ReadonlyArray<string>;
}

export interface PostMergeOutcomeSummary {
  readonly totalCommits: number;
  readonly revertCount: number;
  readonly refixCount: number;
  readonly revertRate: number;
  readonly refixRate: number;
  readonly revertShas: ReadonlyArray<string>;
  readonly refixShas: ReadonlyArray<string>;
}

const MS_PER_DAY = 86_400_000;
const MIN_HEAVY_TEST_LOC = 80;
const TEST_FILE_RE =
  /(?:(?:\.(?:test|spec)\.[^/]+|\.(?:story|e2e)\.ts|^test_[^/]+\.py|_test\.py))$/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|#|\/\*|\*)/;
const SKIP_OR_FOCUS_RE =
  /\.(?:skip|only)\s*\(|\b(?:it|test)\.todo\s*\(|\b(?:xit|fit|xdescribe|fdescribe|xtest|ftest)\s*\(/;
const TEST_CASE_RE =
  /(?<!\.)\b(?:it(?:\.(?:effect|each|live|scoped|concurrent|sequential|fails))*|test(?:\.(?:each|concurrent|sequential|fails))*|describe(?:\.(?:each|concurrent|sequential))*)\s*\(|\bdef\s+test_\w*\s*\(/g;
const STRICT_MATCHER_RE = /\b(?:toBe|toEqual|toStrictEqual|deepStrictEqual|strictEqual)\s*\(/g;
const LOOSE_MATCHER_RE = /(?:\bnot\.toBeUndefined|\b(?:toBeDefined|toBeTruthy|isDefined))\s*\(/g;
const ASSERTION_RE = /(?<!\.)\bexpect\s*\(|\bassert\.|^\s*assert\s+\S/g;
const REVERT_SUBJECT_RE = /^\s*revert\b/i;
const FIX_SUBJECT_RE = /^\s*fix(?:\([^)]+\))?!?:/i;
const DIFF_GIT_RE = /^diff --git (?:"a\/([^"]+)"|a\/(\S+)) (?:"b\/([^"]+)"|b\/(\S+))$/;

const normalizePath = (p: string): string =>
  p
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");

export function isTestFilePath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return (
    normalized.length > 0 &&
    normalized !== "/dev/null" &&
    TEST_FILE_RE.test(normalized.slice(normalized.lastIndexOf("/") + 1))
  );
}

function parseHeaderPath(line: string, prefix: "a/" | "b/"): string {
  const unquoted = normalizePath(line.slice(4).trim().split("\t")[0] ?? "");
  return unquoted === "/dev/null" || !unquoted.startsWith(prefix)
    ? unquoted
    : unquoted.slice(prefix.length);
}

function countMatches(lines: ReadonlyArray<string>, pattern: RegExp): number {
  let count = 0;
  for (const line of lines) {
    pattern.lastIndex = 0;
    while (pattern.exec(line) !== null) count += 1;
  }
  return count;
}

function auditHunk(
  file: string,
  hunkHeader: string,
  removed: ReadonlyArray<string>,
  added: ReadonlyArray<string>,
  violations: Array<TestDiffViolation>,
): void {
  const codeRemoved = removed.filter((line) => !COMMENT_LINE_RE.test(line));
  const codeAdded = added.filter((line) => !COMMENT_LINE_RE.test(line));
  const push = (kind: TestDiffViolationKind, message: string, line?: string) =>
    violations.push({ kind, file, hunkHeader, message, ...(line === undefined ? {} : { line }) });

  for (const line of codeAdded) {
    if (SKIP_OR_FOCUS_RE.test(line)) {
      push("test_skipped_or_focused", `Added skip/todo/only in ${file}.`, line.trim());
    }
  }
  const caseDelta = countMatches(codeRemoved, TEST_CASE_RE) - countMatches(codeAdded, TEST_CASE_RE);
  if (caseDelta > 0) push("test_case_removed", `Removed ${caseDelta} test case(s) in ${file}.`);
  if (
    countMatches(codeRemoved, STRICT_MATCHER_RE) > countMatches(codeAdded, STRICT_MATCHER_RE) &&
    countMatches(codeAdded, LOOSE_MATCHER_RE) > 0
  ) {
    push("matcher_weakened", `Weakened strict matcher to loose matcher in ${file}.`);
  }
  const assertDelta =
    countMatches(codeRemoved, ASSERTION_RE) - countMatches(codeAdded, ASSERTION_RE);
  if (assertDelta > 0) push("assertion_removed", `Removed ${assertDelta} assertion(s) in ${file}.`);
}

export function checkNonWeakeningTestDiff(unifiedDiff: string): TestDiffGuardResult {
  const auditedFileSet = new Set<string>();
  const violations: Array<TestDiffViolation> = [];
  let oldPath = "";
  let newPath = "";
  let hunkHeader: string | null = null;
  let removed: Array<string> = [];
  let added: Array<string> = [];
  let totalDeletedTestLines = 0;

  const activeTestFile = (): string | null =>
    isTestFilePath(oldPath) || isTestFilePath(newPath)
      ? normalizePath(newPath !== "" && newPath !== "/dev/null" ? newPath : oldPath)
      : null;

  const recordActiveFile = (): string | null => {
    const file = activeTestFile();
    if (file !== null) auditedFileSet.add(file);
    return file;
  };

  const flushHunk = (): void => {
    if (hunkHeader === null) return;
    const file = recordActiveFile();
    if (file !== null) {
      totalDeletedTestLines += removed.length;
      auditHunk(file, hunkHeader, removed, added, violations);
    }
    hunkHeader = null;
    removed = [];
    added = [];
  };

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushHunk();
      const m = DIFF_GIT_RE.exec(line);
      oldPath = m?.[1] ?? m?.[2] ?? "";
      newPath = m?.[3] ?? m?.[4] ?? "";
      recordActiveFile();
    } else if (hunkHeader === null && line.startsWith("--- ")) {
      oldPath = parseHeaderPath(line, "a/");
    } else if (hunkHeader === null && line.startsWith("+++ ")) {
      newPath = parseHeaderPath(line, "b/");
      recordActiveFile();
    } else if (line.startsWith("@@ ")) {
      flushHunk();
      hunkHeader = line;
    } else if (hunkHeader !== null && !line.startsWith("\\ ")) {
      if (line.startsWith("-")) removed.push(line.slice(1));
      else if (line.startsWith("+")) added.push(line.slice(1));
    }
  }
  flushHunk();

  return {
    ok: violations.length === 0,
    violations,
    additiveOnly: violations.length === 0 && totalDeletedTestLines === 0,
    auditedFiles: [...auditedFileSet],
  };
}

/** Paths git reports as brand new (`A`) in `git diff --name-status -z` output. */
export function listAddedPaths(nameStatusZ: string): Array<string> {
  const tokens = nameStatusZ.split("\0");
  const added: Array<string> = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++] ?? "";
    if (!status) continue;
    const path = tokens[i++] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) i += 1;
    if (status === "A") added.push(normalizePath(path));
  }
  return added;
}

/** Mechanical signals for the test keep bar in docs/internals/15_testing.md. */
export function findTestBloat(nameStatusZ: string, unifiedDiff: string) {
  let testAdded = 0;
  let prodAdded = 0;
  let file = "";
  let inHunk = false;
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) inHunk = true;
    else if (!inHunk && line.startsWith("+++ ")) file = parseHeaderPath(line, "b/");
    else if (inHunk && line.startsWith("+")) {
      if (isTestFilePath(file)) testAdded += 1;
      else if (!file.toLowerCase().endsWith(".md")) prodAdded += 1;
    }
  }
  const isHeavy = testAdded >= MIN_HEAVY_TEST_LOC && prodAdded > 0 && testAdded > prodAdded * 2;
  return {
    addedTestFiles: listAddedPaths(nameStatusZ).filter(isTestFilePath),
    testLocHeavy: isHeavy ? { testAdded, prodAdded } : undefined,
  };
}

export function analyzePostMergeOutcomes(
  commits: ReadonlyArray<PostMergeCommitRecord>,
  windowDays = 7,
): PostMergeOutcomeSummary {
  if (!Number.isFinite(windowDays) || windowDays < 0) {
    throw new RangeError("windowDays must be a non-negative finite number");
  }
  const windowMs = windowDays * MS_PER_DAY;
  const ordered = commits
    .map((commit, index) => ({ commit, index }))
    .sort((a, b) => a.commit.timestampMs - b.commit.timestampMs || a.index - b.index);
  const lastTouchedByFile = new Map<string, number>();
  const revertShas: Array<string> = [];
  const refixShas: Array<string> = [];

  for (const { commit } of ordered) {
    const files = commit.files.map(normalizePath).filter((file) => file.length > 0);
    if (REVERT_SUBJECT_RE.test(commit.subject)) {
      revertShas.push(commit.sha);
    } else if (
      FIX_SUBJECT_RE.test(commit.subject) &&
      files.some((file) => {
        const prev = lastTouchedByFile.get(file);
        return prev !== undefined && commit.timestampMs - prev <= windowMs;
      })
    ) {
      refixShas.push(commit.sha);
    }
    for (const file of files) lastTouchedByFile.set(file, commit.timestampMs);
  }

  const totalCommits = commits.length;
  return {
    totalCommits,
    revertCount: revertShas.length,
    refixCount: refixShas.length,
    revertRate: totalCommits === 0 ? 0 : revertShas.length / totalCommits,
    refixRate: totalCommits === 0 ? 0 : refixShas.length / totalCommits,
    revertShas,
    refixShas,
  };
}
