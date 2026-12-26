import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE = "t3code/no-tautological-test-assertions";
const rule = createOxlintRuleHarness(RULE, { filename: "fixture.test.ts" });

const reportsEvery = (count: number) => (output: string) => {
  assert.equal(output.match(/no-tautological-test-assertions/g)?.length, count);
  assert.match(output, /Assert an observable output of the code under test instead/);
  assert.include(output, "docs/internals/15_testing.md");
};

describe(RULE, () => {
  rule.invalid(
    "reports equality between identical pure operands",
    `
      expect(true).toBe(true);
      expect("a").toEqual('a');
      expect(x).toBe(x);
      expect(x as string, "message").toStrictEqual(x);
      expect(a.b[0]).toBe(a.b[0]);
      expect(this.value).toEqual(this.value);
      assert.equal(1, 1);
      assert.strictEqual(a.b, a.b);
      assert.deepEqual(a["b"], a.b);
      assert.deepStrictEqual(a[key], a[key]);
    `,
    reportsEvery(10),
  );

  rule.invalid(
    "reports trivial checks on matching literals",
    `
      expect(true).toBeTruthy();
      expect(false).toBeFalsy();
      expect(null).toBeNull();
      expect(undefined).toBeUndefined();
      expect("x").toBeDefined();
      assert.isTrue(true);
      assert.isFalse(false);
      assert.ok(true);
    `,
    reportsEvery(8),
  );

  rule.valid(
    "allows assertions that can fail, negations, calls, and NaN",
    `
      expect(result).toBe(true);
      expect(result).toBeDefined();
      expect(fn()).toBe(fn());
      expect(a.get().b).toBe(a.get().b);
      expect(a[next()]).toBe(a[next()]);
      expect(a.b).toBe(a.c);
      expect(a[b]).toBe(a.b);
      expect(1).toBe("1");
      expect(/a/).toBe(/a/);
      expect(x).not.toBe(x);
      expect(true).not.toBeTruthy();
      expect(false).toBeTruthy();
      expect(NaN).toBe(NaN);
      expect(Number.NaN).toEqual(Number.NaN);
      expect(...args).toBe(...args);
      assert.strictEqual(actual, expected);
      assert.notStrictEqual(x, x);
      assert.isTrue(result);
      assert.ok(false);
    `,
  );
});

createOxlintRuleHarness(RULE).valid("ignores non-test files", `expect(true).toBe(true);`);
