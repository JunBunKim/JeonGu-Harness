// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Vitest loads this reporter outside any Effect runtime.
import * as NodePath from "node:path";
import type { Reporter, TestModule } from "vite-plus/test/node";

import { testReport } from "./cached-tests.ts";
import { cliTestFiles } from "./cli-test-files.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");

/** Fails a run that leaves out a file it was given, which Vitest does silently when no project has it. */
export default class PickedFilesReporter implements Reporter {
  async onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    const ran = modules.map(({ moduleId }) =>
      NodePath.relative(root, moduleId).replaceAll("\\", "/"),
    );
    const missing = (await cliTestFiles())?.filter((file) => !ran.includes(file));
    if (missing?.length === 0) return;
    console.error(testReport([], missing ?? ["every file, because one named file is gone"]));
    process.exitCode = 1;
  }
}
