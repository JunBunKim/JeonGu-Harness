import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-workflow-human-approval-writes");

describe("t3code/no-workflow-human-approval-writes", () => {
  rule.valid(
    "allows other workflow imports",
    `import * as Workflows from "../workflows/Workflows.ts"; export const w = Workflows;`,
  );
  rule.invalid(
    "reports value import",
    `import * as H from "../../../workflows/HumanWorkflowApprovals.ts"; export const a = H;`,
  );
  rule.invalid(
    "reports type import",
    `import type { HumanWorkflowApprovals } from "./HumanWorkflowApprovals.ts"; export type A = HumanWorkflowApprovals;`,
  );
  rule.invalid("reports re-export", `export * from "./workflows/HumanWorkflowApprovals.ts";`);
  rule.invalid(
    "reports dynamic import",
    `export const load = () => import("./workflows/HumanWorkflowApprovals.ts");`,
  );
});
