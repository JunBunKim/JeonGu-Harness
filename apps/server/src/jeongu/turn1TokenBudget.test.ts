import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { t3CodeOrchestrationInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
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
  const systemPrompt = yield* fs.readFileString(
    path.resolve(import.meta.dirname, "../../../../docs/SYSTEM.md"),
  );
  return {
    systemPrompt,
    memoryCue: CLAUDE_CUSTOM_SYSTEM_PROMPT_MEMORY_CUE,
    minimalDynamicAppend: buildMinimalClaudeDynamicAppend(),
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
      const report = checkTurn1TokenCeilings(yield* loadLiveTurn1BudgetInput);

      expect(report.measurement.enableArtifactDefault).toBe(false);
      expect(report.measurement.sections.systemPrompt.bytes).toBeGreaterThan(0);
      expect(report.measurement.sections.memoryCue.bytes).toBeGreaterThan(0);
      expect(report.measurement.sections.minimalDynamicAppend.bytes).toBeGreaterThan(0);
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
        systemPrompt: "s".repeat(sysCeiling.maxBytes),
        memoryCue: "m".repeat(cueCeiling.maxBytes),
        minimalDynamicAppend: "d".repeat(TURN1_TOKEN_CEILINGS.minimalDynamicAppend.maxBytes),
        enableArtifactDefault: false,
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
        const ungatedAppend =
          buildRuntimeInstructions({
            harness: "Claude Code",
            agentFeedback: "off",
            pullRequestLinking: true,
            runtimePolicy: { cwd: null },
          }) +
          t3CodeOrchestrationInstructions({
            widgetRouting: true,
            browserTools: true,
            peerLinks: true,
          });

        const ungatedReport = checkTurn1TokenCeilings({
          ...liveInput,
          minimalDynamicAppend: ungatedAppend,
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
          minimalDynamicAppend: "minimal append with preview_* and t3_environment_links",
        });
        expect(subtleLeak.ok).toBe(false);
        expect(
          subtleLeak.violations.map((v) =>
            v.kind === "forbidden_marker_leaked" ? v.marker : v.kind,
          ),
        ).toEqual(["preview_*", "t3_environment_links"]);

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
