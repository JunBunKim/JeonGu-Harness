import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const WEB_SRC_PATTERN = /(?:^|\/)(apps\/web\/src\/.+\.tsx?)$/u;
const IGNORED_TEST_PATTERN =
  /(?:\.(?:test|spec|story|testkit)\.[^/]+$|\/(?:test|tests|testkit)\/)/u;
const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window"]);
const TIMER_FUNCTIONS = new Set([
  "setTimeout",
  "setInterval",
  "requestAnimationFrame",
  "requestIdleCallback",
]);
const MESSAGE =
  "Avoid imperative timers in web UI code. Derive state in render, act in event handlers, or use state/CSS transitions instead; if synchronizing with an external timer is unavoidable, suppress with an explicit -- reason.";

const isImperativeTimerCallee = (callee: unknown): boolean => {
  const expr = unwrapExpression(callee);
  if (Option.isNone(expr)) return false;
  if (expr.value.type === "Identifier") return TIMER_FUNCTIONS.has(expr.value.name);
  if (expr.value.type !== "MemberExpression") return false;
  if (expr.value.computed && expr.value.property.type === "Identifier") return false;
  const obj = unwrapExpression(expr.value.object);
  if (
    Option.isNone(obj) ||
    obj.value.type !== "Identifier" ||
    !GLOBAL_OBJECTS.has(obj.value.name)
  ) {
    return false;
  }
  const prop = getPropertyName(expr.value.property);
  return Option.isSome(prop) && TIMER_FUNCTIONS.has(prop.value);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow imperative timers in non-test web UI source files." },
  },
  create(context) {
    const webPath = WEB_SRC_PATTERN.exec(context.filename.replaceAll("\\", "/"))?.[1];
    if (!webPath || IGNORED_TEST_PATTERN.test(webPath)) return {};
    return {
      CallExpression(node) {
        if (isImperativeTimerCallee(node.callee)) {
          context.report({ node: node.callee, message: MESSAGE });
        }
      },
    };
  },
});
