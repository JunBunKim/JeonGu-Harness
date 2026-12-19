import { defineRule } from "@oxlint/plugins";

const WRITES_MODULE = /(?:^|\/)HumanWorkflowApprovals(?:\.ts)?$/u;
const message =
  "Only the client RPC a person's session calls records a human workflow approval (ws.ts). Nothing an agent or CLI can reach may import HumanWorkflowApprovals.";
const importsWrites = (source: unknown) =>
  typeof source === "object" &&
  source !== null &&
  "value" in source &&
  typeof source.value === "string" &&
  WRITES_MODULE.test(source.value);

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Forbid HumanWorkflowApprovals imports outside ws.ts and server.ts." },
  },
  create(context) {
    const check = (node: Parameters<typeof context.report>[0]["node"] & { source?: unknown }) => {
      if (importsWrites(node.source)) context.report({ node, message });
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
    };
  },
});
