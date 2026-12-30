// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Vitest loads this reporter outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type { Reporter, TestModule } from "vite-plus/test/node";

import { testReportHeader } from "./cached-tests.ts";
import { cliTestFiles } from "./cli-test-files.ts";
import { KNOWN_FAILURES_PATH, readKnownFailures } from "./known-failures.ts";

export const root = NodePath.resolve(import.meta.dirname, "../..");
export const repoPath = (path: string) => NodePath.relative(root, path).replaceAll("\\", "/");
export const list = await Effect.runPromise(
  readKnownFailures(NodeFS.readFileSync(NodePath.join(root, KNOWN_FAILURES_PATH), "utf8")),
);

// Vitest is silent when no project has a file it was given. And a listed name must be exactly one
// test, since the name is all that moves a test from the main run to the listed one.
export async function silentProblems(modules: ReadonlyArray<TestModule>) {
  const files = modules.map(({ moduleId }) => repoPath(moduleId));
  const tests = modules.flatMap(({ children }, index) =>
    [...children.allTests()].map(({ fullName }) => `${files[index]} > ${fullName}`),
  );
  const named = (await cliTestFiles()) ?? ["every file, because one named file is gone"];
  return [
    ...named
      .filter((file) => !files.includes(file))
      .map((file) => `no result (never ran, or was stopped): ${file}`),
    ...list.flatMap(({ file, test }) => {
      const count = tests.filter((name) => name === `${file} > ${test}`).length;
      if (count === 1 || !files.includes(file)) return [];
      return `listed, but ${count} tests have this name: ${file} > ${test}`;
    }),
  ];
}

export default class PickedFilesReporter implements Reporter {
  async onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    const problems = await silentProblems(modules);
    if (problems.length === 0) return;
    console.error([testReportHeader, ...problems].join("\n  "));
    process.exitCode = 1;
  }
}
