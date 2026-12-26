import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/u;
const EXPECT_EQUALITY = new Set(["toBe", "toEqual", "toStrictEqual"]);
const ASSERT_EQUALITY = new Set(["equal", "strictEqual", "deepEqual", "deepStrictEqual"]);

const isLiteral = (node: unknown, value: boolean | null): boolean => {
  const expression = Option.getOrUndefined(unwrapExpression(node));
  return expression?.type === "Literal" && expression.value === value;
};

const isDefinedLiteral = (node: unknown): boolean =>
  Option.getOrUndefined(unwrapExpression(node))?.type === "Literal" && !isLiteral(node, null);

const TRIVIAL_EXPECT = new Map<string, (actual: unknown) => boolean>([
  ["toBeTruthy", (actual) => isLiteral(actual, true)],
  ["toBeFalsy", (actual) => isLiteral(actual, false)],
  ["toBeNull", (actual) => isLiteral(actual, null)],
  ["toBeUndefined", (actual) => isIdentifier(unwrapExpression(actual), "undefined")],
  ["toBeDefined", isDefinedLiteral],
]);
const TRIVIAL_ASSERT = new Map([
  ["isTrue", true],
  ["ok", true],
  ["isFalse", false],
]);

const staticKey = (node: ESTree.MemberExpression): string | undefined => {
  if (node.computed) {
    return node.property.type === "Literal" ? String(node.property.value) : undefined;
  }
  return node.property.type === "Identifier" ? node.property.name : undefined;
};

// Calls never match, since two calls can differ. NaN never matches, since NaN !== NaN.
const isSamePureOperand = (leftNode: unknown, rightNode: unknown): boolean => {
  const left = Option.getOrUndefined(unwrapExpression(leftNode));
  const right = Option.getOrUndefined(unwrapExpression(rightNode));
  if (left?.type === "ThisExpression") return right?.type === "ThisExpression";
  if (left?.type === "Literal" && right?.type === "Literal") return left.value === right.value;
  if (left?.type === "Identifier" && right?.type === "Identifier") {
    return left.name === right.name && left.name !== "NaN";
  }
  if (left?.type !== "MemberExpression" || right?.type !== "MemberExpression") return false;
  if (!isSamePureOperand(left.object, right.object)) return false;

  const key = staticKey(left);
  if (key !== undefined) return key === staticKey(right) && key !== "NaN";
  return left.computed && right.computed && isSamePureOperand(left.property, right.property);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow test assertions that pass whatever the code under test does.",
    },
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};

    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression") return;
        const matcher = Option.getOrUndefined(getPropertyName(node.callee.property));
        const target = Option.getOrUndefined(unwrapExpression(node.callee.object));
        if (matcher === undefined || target === undefined) return;

        let isTautology = false;
        // `expect(x).not` and `.resolves` put a member expression here, so they never match.
        if (
          target.type === "CallExpression" &&
          isIdentifier(Option.some(target.callee), "expect")
        ) {
          const actual = target.arguments[0];
          isTautology =
            (EXPECT_EQUALITY.has(matcher) && isSamePureOperand(actual, node.arguments[0])) ||
            TRIVIAL_EXPECT.get(matcher)?.(actual) === true;
        } else if (isIdentifier(Option.some(target), "assert")) {
          const literal = TRIVIAL_ASSERT.get(matcher);
          isTautology =
            (ASSERT_EQUALITY.has(matcher) &&
              isSamePureOperand(node.arguments[0], node.arguments[1])) ||
            (literal !== undefined && isLiteral(node.arguments[0], literal));
        }
        if (!isTautology) return;

        context.report({
          node,
          message:
            "This assertion always passes, so it proves nothing. Assert an observable output of the code under test instead (docs/internals/15_testing.md).",
        });
      },
    };
  },
});
