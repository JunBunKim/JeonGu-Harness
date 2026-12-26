import { describe, expect, it } from "@effect/vitest";

import {
  analyzePostMergeOutcomes,
  checkNonWeakeningTestDiff,
  findTestBloat,
  type PostMergeCommitRecord,
} from "./testDiffGuard.ts";

const DAY_MS = 86_400_000;
const BASE_TS = 1_700_000_000_000;

const diffFor = (file: string, lines: ReadonlyArray<string>): string =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,4 +1,4 @@",
    ...lines,
  ].join("\n");

const commitAt = (
  sha: string,
  offsetMs: number,
  subject: string,
  files: ReadonlyArray<string>,
): PostMergeCommitRecord => ({ sha, timestampMs: BASE_TS + offsetMs, subject, files });

describe("checkNonWeakeningTestDiff", () => {
  it("passes purely additive fixture fields and test cases while ignoring non-test files", () => {
    const diff = [
      diffFor("apps/server/src/foo.ts", ["-const x = 1;", "+const x = 2;"]),
      diffFor("apps/server/src/foo.test.ts", [
        " const fixture = { id: 'a',",
        "+  extraFlag: true,",
        " };",
        "+it('checks additive behavior', () => { expect(fixture.extraFlag).toBe(true); });",
      ]),
    ].join("\n");

    expect(checkNonWeakeningTestDiff(diff)).toEqual({
      ok: true,
      violations: [],
      additiveOnly: true,
      auditedFiles: ["apps/server/src/foo.test.ts"],
    });
  });

  it("rejects skipped, todo, focused, and removed test cases", () => {
    const skipped = checkNonWeakeningTestDiff(
      diffFor("apps/server/src/foo.spec.ts", [
        "+it.skip('a', () => {});",
        "+test.only('b', () => {});",
        "+it.todo('c');",
        "+xit('d', () => {});",
        "+fit('e', () => {});",
        "+describe.skip('f', () => {});",
      ]),
    );
    expect([skipped.ok, skipped.additiveOnly]).toEqual([false, false]);
    expect(skipped.violations.map((v) => v.kind)).toEqual(Array(6).fill("test_skipped_or_focused"));

    const removed = checkNonWeakeningTestDiff(
      diffFor("apps/server/stories/Guard.story.ts", [
        "-it.effect('enforces invariant', () => Effect.void);",
        "-describe('removed block', () => {});",
      ]),
    );
    expect(removed.ok).toBe(false);
    expect(removed.violations.map((v) => v.kind)).toEqual(["test_case_removed"]);
  });

  it("rejects matcher weakening and net assertion removal while allowing replacement", () => {
    const weakened = checkNonWeakeningTestDiff(
      [
        diffFor("src/a.test.ts", ["-expect(x).toStrictEqual(1);", "+expect(x).toBeDefined();"]),
        diffFor("src/b.e2e.ts", ["-assert.deepStrictEqual(x, 1);", "+assert.isDefined(x);"]),
        diffFor("src/c.test.ts", ["-expect(ok).toBe(true);", "+expect(ok).not.toBeUndefined();"]),
      ].join("\n"),
    );
    expect(weakened.ok).toBe(false);
    expect(weakened.violations.map((v) => `${v.file}:${v.kind}`)).toEqual([
      "src/a.test.ts:matcher_weakened",
      "src/b.e2e.ts:matcher_weakened",
      "src/c.test.ts:matcher_weakened",
    ]);

    const dropped = checkNonWeakeningTestDiff(
      diffFor("src/test_guard.py", [
        "-expect(a).toBe(1);",
        "-assert.strictEqual(b, 2);",
        "+// expect(a).toBe(1);",
        "+expect(a).toBe(1);",
      ]),
    );
    expect(dropped.ok).toBe(false);
    expect(dropped.violations.map((v) => v.kind)).toEqual(["assertion_removed"]);

    const replaced = checkNonWeakeningTestDiff(
      diffFor("src/guard_test.py", [
        "-it('old', () => { expect(/a/.test(s)).toBe(true); });",
        "+it('new', () => { expect(/b/.test(s)).toBe(true); });",
      ]),
    );
    expect(replaced).toEqual({
      ok: true,
      violations: [],
      additiveOnly: false,
      auditedFiles: ["src/guard_test.py"],
    });
  });
});

describe("findTestBloat", () => {
  const added = (count: number) => Array.from({ length: count }, (_, i) => `+line ${i}`);
  const bloatFor = (testAdded: number, prodAdded: number) =>
    findTestBloat(
      "",
      [
        diffFor("src/foo.test.ts", ["-old", ...added(testAdded)]),
        diffFor("src/foo.ts", added(prodAdded)),
        diffFor("docs/foo.md", added(500)),
      ].join("\n"),
    ).testLocHeavy;

  it("lists only brand-new test files", () => {
    const nameStatusZ =
      "A\0src/new.test.ts\0A\0src/new.ts\0M\0src/edited.test.ts\0" +
      "R100\0src/old.ts\0src/moved.test.ts\0D\0src/gone.test.ts\0";
    expect(findTestBloat(nameStatusZ, "").addedTestFiles).toEqual(["src/new.test.ts"]);
  });

  it("flags test LOC only at 80+ lines and above twice the non-docs production LOC", () => {
    expect(bloatFor(81, 40)).toEqual({ testAdded: 81, prodAdded: 40 });
    expect(bloatFor(80, 39)).toEqual({ testAdded: 80, prodAdded: 39 });
    expect([bloatFor(80, 40), bloatFor(79, 1), bloatFor(200, 0)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("analyzePostMergeOutcomes", () => {
  it("classifies reverts, same-file re-fixes across exact window boundaries, and empty history", () => {
    const commits = [
      commitAt("c5-late", 7 * DAY_MS + 1, "fix(server): outside 7d window", ["src/b.ts"]),
      commitAt("c1-feat", 0, "feat(server): add alpha and beta", ["src/a.ts", "src/b.ts"]),
      commitAt("c2-feat", 2 * DAY_MS, "feat(server): extend alpha", ["src/a.ts"]),
      commitAt("c3-refix", 9 * DAY_MS, "fix(server): exact 7d from c2", ["src/a.ts"]),
      commitAt("c4-revert", 3 * DAY_MS, 'Revert "feat(server): add delta"', ["src/d.ts"]),
      commitAt("c6-new", 1 * DAY_MS, "fix: untouched file", ["src/c.ts"]),
    ];

    expect(analyzePostMergeOutcomes(commits, 7)).toEqual({
      totalCommits: 6,
      revertCount: 1,
      refixCount: 1,
      revertRate: 1 / 6,
      refixRate: 1 / 6,
      revertShas: ["c4-revert"],
      refixShas: ["c3-refix"],
    });
    const empty = analyzePostMergeOutcomes([]);
    expect([empty.totalCommits, empty.revertRate, empty.refixRate]).toEqual([0, 0, 0]);
  });
});
