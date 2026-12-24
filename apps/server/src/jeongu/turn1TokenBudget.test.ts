import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { t3CodeOrchestrationInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { CLAUDE_CUSTOM_SYSTEM_PROMPT_MEMORY_CUE } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildMinimalClaudeDynamicAppend,
  checkTurn1TokenCeilings,
  decodeDefaultClaudeSettings,
  FORBIDDEN_MINIMAL_DYNAMIC_MARKERS,
  measureUtf8Text,
  TURN1_TOKEN_CEILINGS,
  type Turn1PromptBudgetInput,
} from "./turn1TokenBudget.ts";

const loadLiveTurn1BudgetInput = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(
    path.resolve(import.meta.dirname, "../../../../docs/SYSTEM.md"),
  );
  const systemPrompt = text.replace(/\r?\n$/, "");
  const withMcp = buildMinimalClaudeDynamicAppend(systemPrompt);
  const withoutMcp = buildMinimalClaudeDynamicAppend(systemPrompt, { mcp: false });
  return {
    systemPrompt,
    memoryCue: CLAUDE_CUSTOM_SYSTEM_PROMPT_MEMORY_CUE,
    minimalDynamicAppend: withMcp.append,
    minimalDynamicAppendWithoutMcp: withoutMcp.append,
    combinedCustomTurn1Prompt: withMcp.combinedCustomTurn1Prompt,
    combinedCustomTurn1PromptWithoutMcp: withoutMcp.combinedCustomTurn1Prompt,
    enableArtifactDefault: decodeDefaultClaudeSettings().enableArtifact,
  } satisfies Turn1PromptBudgetInput;
});

describe("Turn-1 token-ceiling regression guard", () => {
  it("counts UTF-8 bytes rather than UTF-16 code units", () => {
    expect(measureUtf8Text("abc")).toEqual({ bytes: 3, estimatedTokens: 1 });
    expect(measureUtf8Text("한글")).toEqual({ bytes: 6, estimatedTokens: 2 });
  });

  it.effect("passes live repo Turn-1 prompt sections and default ClaudeSettings", () =>
    Effect.gen(function* () {
      const live = yield* loadLiveTurn1BudgetInput;
      const report = checkTurn1TokenCeilings(live);

      expect(report.measurement.enableArtifactDefault).toBe(false);
      expect(report.measurement.sections.systemPrompt.bytes).toBeGreaterThan(0);
      expect(report.measurement.sections.memoryCue.bytes).toBeGreaterThan(0);
      expect(report.measurement.sections.minimalDynamicAppend.bytes).toBeGreaterThan(0);
      expect(report.measurement.sections.minimalDynamicAppendWithoutMcp.bytes).toBeGreaterThan(0);
      for (const tool of ["t3_background_wait", "send_to_user"]) {
        expect(live.minimalDynamicAppend).toContain(tool);
        expect(live.minimalDynamicAppendWithoutMcp).not.toContain(tool);
      }
      // A custom prompt carries the same append, with T3's helper wording in place of Claude's.
      const minimal = { browserTools: false, peerLinks: false };
      const customAppend = live.minimalDynamicAppend.replace(
        t3CodeOrchestrationInstructions(minimal),
        () => t3CodeOrchestrationInstructions({ ...minimal, helpers: "t3" }),
      );
      for (const [combined, append] of [
        [live.combinedCustomTurn1Prompt, customAppend],
        [live.combinedCustomTurn1PromptWithoutMcp, live.minimalDynamicAppendWithoutMcp],
      ] as const) {
        expect(combined).toContain(live.systemPrompt);
        expect(combined).toContain(append);
        expect(combined).toContain(live.memoryCue);
      }
      expect(report.measurement.sections.combinedCustomTurn1PromptWithoutMcp.bytes).toBeLessThan(
        report.measurement.sections.combinedCustomTurn1Prompt.bytes,
      );
      expect(report.measurement.leakedMinimalDynamicMarkers).toEqual([]);
      expect(report.violations).toEqual([]);
      expect(report.ok).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects oversized SYSTEM.md, memoryCue, and combined Turn-1 drift", () =>
    Effect.gen(function* () {
      const liveInput = yield* loadLiveTurn1BudgetInput;
      const sysCeiling = TURN1_TOKEN_CEILINGS.systemPrompt;
      const cueCeiling = TURN1_TOKEN_CEILINGS.memoryCue;

      const oversizedSystem = checkTurn1TokenCeilings({
        ...liveInput,
        systemPrompt: "x".repeat(sysCeiling.maxBytes + 40),
      });
      expect(oversizedSystem.ok).toBe(false);
      expect(oversizedSystem.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "bytes_exceeded",
            section: "systemPrompt",
            actual: sysCeiling.maxBytes + 40,
            ceiling: sysCeiling.maxBytes,
          }),
          expect.objectContaining({
            kind: "tokens_exceeded",
            section: "systemPrompt",
            ceiling: sysCeiling.maxEstimatedTokens,
          }),
        ]),
      );

      const oversizedCue = checkTurn1TokenCeilings({
        ...liveInput,
        memoryCue: "m".repeat(cueCeiling.maxBytes + 16),
      });
      expect(oversizedCue.ok).toBe(false);
      expect(oversizedCue.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "bytes_exceeded",
            section: "memoryCue",
            actual: cueCeiling.maxBytes + 16,
            ceiling: cueCeiling.maxBytes,
          }),
        ]),
      );

      const combinedDrift = checkTurn1TokenCeilings({
        ...liveInput,
        combinedCustomTurn1Prompt: "d".repeat(
          TURN1_TOKEN_CEILINGS.combinedCustomTurn1Prompt.maxBytes + 1,
        ),
      });
      expect(combinedDrift.ok).toBe(false);
      expect(combinedDrift.violations.map((v) => `${v.kind}:${v.section}`)).toEqual([
        "bytes_exceeded:combinedCustomTurn1Prompt",
        "tokens_exceeded:combinedCustomTurn1Prompt",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects bloated dynamic append, leaked gated markers, and enableArtifact default",
    () =>
      Effect.gen(function* () {
        const liveInput = yield* loadLiveTurn1BudgetInput;
        const oversizedWithoutMcp = checkTurn1TokenCeilings({
          ...liveInput,
          minimalDynamicAppendWithoutMcp: "x".repeat(533),
        });
        expect(oversizedWithoutMcp.ok).toBe(false);
        expect(oversizedWithoutMcp.violations).toMatchObject([
          { kind: "bytes_exceeded", section: "minimalDynamicAppendWithoutMcp", ceiling: 532 },
          { kind: "tokens_exceeded", section: "minimalDynamicAppendWithoutMcp", ceiling: 133 },
        ]);

        const ungated = buildMinimalClaudeDynamicAppend(liveInput.systemPrompt, {
          optionalCapabilities: true,
        });

        const ungatedReport = checkTurn1TokenCeilings({
          ...liveInput,
          minimalDynamicAppend: ungated.append,
          combinedCustomTurn1Prompt: ungated.combinedCustomTurn1Prompt,
        });
        expect(ungatedReport.ok).toBe(false);
        expect(ungatedReport.violations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "bytes_exceeded",
              section: "minimalDynamicAppend",
              ceiling: TURN1_TOKEN_CEILINGS.minimalDynamicAppend.maxBytes,
            }),
            expect.objectContaining({
              kind: "bytes_exceeded",
              section: "combinedCustomTurn1Prompt",
              ceiling: TURN1_TOKEN_CEILINGS.combinedCustomTurn1Prompt.maxBytes,
            }),
            ...FORBIDDEN_MINIMAL_DYNAMIC_MARKERS.map((marker) =>
              expect.objectContaining({
                kind: "forbidden_marker_leaked",
                section: "minimalDynamicAppend",
                marker,
              }),
            ),
          ]),
        );

        const subtleLeak = checkTurn1TokenCeilings({
          ...liveInput,
          minimalDynamicAppend: "minimal append with preview_*",
          minimalDynamicAppendWithoutMcp: "minimal append with t3_environment_links",
        });
        expect(subtleLeak.ok).toBe(false);
        expect(subtleLeak.violations).toMatchObject([
          { kind: "forbidden_marker_leaked", section: "minimalDynamicAppend", marker: "preview_*" },
          {
            kind: "forbidden_marker_leaked",
            section: "minimalDynamicAppendWithoutMcp",
            marker: "t3_environment_links",
          },
        ]);

        const artifactEnabled = checkTurn1TokenCeilings({
          ...liveInput,
          enableArtifactDefault: true,
        });
        expect(artifactEnabled.ok).toBe(false);
        expect(artifactEnabled.violations).toEqual([
          expect.objectContaining({
            kind: "enable_artifact_default_enabled",
            section: "claudeSettings.enableArtifact",
            actual: true,
            ceiling: false,
          }),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
