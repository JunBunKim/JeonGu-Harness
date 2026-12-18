import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
        const joined = Object.values(context)
          .map((entry) => entry.value)
          .join("\n");
        NodeAssert.match(joined, /preview_\*/);
        NodeAssert.match(joined, /t3_environment_links/);
        NodeAssert.match(joined, /<pull_request_linking>/);
      },
    );

    it("omits preview_*, peer-link, and PR-linking blocks when gated off", () => {
      const context = buildCodexAdditionalContext(
        { ...runtime, pullRequestLinking: false },
        { browser: false, device: false, peerLinks: false },
      );
      const joined = Object.values(context)
        .map((entry) => entry.value)
        .join("\n");
      NodeAssert.doesNotMatch(joined, /preview_\*/);
      NodeAssert.match(joined, /html_preview/);
      NodeAssert.doesNotMatch(joined, /t3_environment_links/);
      NodeAssert.doesNotMatch(joined, /t3_environment_link/);
      NodeAssert.doesNotMatch(joined, /<pull_request_linking>/);
    });
  });
});
