import { ClaudeSettings } from "@t3tools/contracts";
import { t3CodeOrchestrationInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Schema from "effect/Schema";

const SECTION_NAMES = [
  "systemPrompt",
  "memoryCue",
  "minimalDynamicAppend",
  "combinedCustomTurn1Prompt",
] as const;

export type Turn1SectionName = (typeof SECTION_NAMES)[number];

export interface Turn1SizeMeasurement {
  readonly bytes: number;
  readonly estimatedTokens: number;
}

export interface Turn1SectionCeiling {
  readonly maxBytes: number;
  readonly maxEstimatedTokens: number;
}

export interface Turn1TokenCeilings extends Readonly<
  Record<Turn1SectionName, Turn1SectionCeiling>
> {
  readonly requireEnableArtifactFalse: boolean;
  readonly forbiddenMinimalDynamicMarkers: ReadonlyArray<string>;
}

export interface Turn1PromptBudgetInput {
  readonly systemPrompt: string;
  readonly memoryCue: string;
  readonly minimalDynamicAppend: string;
  readonly enableArtifactDefault: boolean;
}

export interface Turn1PromptBudgetMeasurement {
  readonly sections: Readonly<Record<Turn1SectionName, Turn1SizeMeasurement>>;
  readonly enableArtifactDefault: boolean;
  readonly leakedMinimalDynamicMarkers: ReadonlyArray<string>;
}

export type Turn1BudgetViolation =
  | {
      readonly kind: "bytes_exceeded" | "tokens_exceeded";
      readonly section: Turn1SectionName;
      readonly actual: number;
      readonly ceiling: number;
      readonly message: string;
    }
  | {
      readonly kind: "forbidden_marker_leaked";
      readonly section: "minimalDynamicAppend";
      readonly marker: string;
      readonly message: string;
    }
  | {
      readonly kind: "enable_artifact_default_enabled";
      readonly section: "claudeSettings.enableArtifact";
      readonly actual: true;
      readonly ceiling: false;
      readonly message: string;
    };

export interface Turn1TokenCeilingReport {
  readonly measurement: Turn1PromptBudgetMeasurement;
  readonly violations: ReadonlyArray<Turn1BudgetViolation>;
  readonly ok: boolean;
}

export const FORBIDDEN_MINIMAL_DYNAMIC_MARKERS = [
  "preview_*",
  "t3_environment_links",
  "<pull_request_linking>",
  "t3_widget_set",
] as const;

// Ceilings give ~10-15% headroom above baseline measurements (updated for upstream
// T3_CODE_ORCHESTRATION_INSTRUCTIONS +477B reviewer guidance in v0.1.18-nightly.20261219.6465)
// while catching re-bloated prompt sections or re-enabled gated prose well below pre-M2a sizes.
export const TURN1_TOKEN_CEILINGS: Turn1TokenCeilings = {
  systemPrompt: { maxBytes: 2_760, maxEstimatedTokens: 690 },
  memoryCue: { maxBytes: 620, maxEstimatedTokens: 155 },
  minimalDynamicAppend: { maxBytes: 4_880, maxEstimatedTokens: 1_220 },
  combinedCustomTurn1Prompt: { maxBytes: 8_080, maxEstimatedTokens: 2_020 },
  requireEnableArtifactFalse: true,
  forbiddenMinimalDynamicMarkers: FORBIDDEN_MINIMAL_DYNAMIC_MARKERS,
};

const textEncoder = new TextEncoder();
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

export function measureUtf8Text(text: string): Turn1SizeMeasurement {
  const bytes = textEncoder.encode(text).length;
  return { bytes, estimatedTokens: Math.ceil(bytes / 4) };
}

export function buildMinimalClaudeDynamicAppend(): string {
  return (
    buildRuntimeInstructions({
      harness: "Claude Code",
      agentFeedback: "off",
      pullRequestLinking: false,
      runtimePolicy: { cwd: null },
    }) +
    t3CodeOrchestrationInstructions({
      widgetRouting: false,
      browserTools: false,
      peerLinks: false,
    })
  );
}

export function decodeDefaultClaudeSettings(): ClaudeSettings {
  return decodeClaudeSettings({});
}

export function measureTurn1PromptBudget(
  input: Turn1PromptBudgetInput,
  forbiddenMarkers: ReadonlyArray<string> = FORBIDDEN_MINIMAL_DYNAMIC_MARKERS,
): Turn1PromptBudgetMeasurement {
  const combined = [input.systemPrompt, input.minimalDynamicAppend, input.memoryCue].join("\n\n");
  return {
    sections: {
      systemPrompt: measureUtf8Text(input.systemPrompt),
      memoryCue: measureUtf8Text(input.memoryCue),
      minimalDynamicAppend: measureUtf8Text(input.minimalDynamicAppend),
      combinedCustomTurn1Prompt: measureUtf8Text(combined),
    },
    enableArtifactDefault: input.enableArtifactDefault,
    leakedMinimalDynamicMarkers: forbiddenMarkers.filter((marker) =>
      input.minimalDynamicAppend.includes(marker),
    ),
  };
}

export function checkTurn1TokenCeilings(
  input: Turn1PromptBudgetInput,
  ceilings: Turn1TokenCeilings = TURN1_TOKEN_CEILINGS,
): Turn1TokenCeilingReport {
  const measurement = measureTurn1PromptBudget(input, ceilings.forbiddenMinimalDynamicMarkers);
  const violations: Array<Turn1BudgetViolation> = [];

  for (const section of SECTION_NAMES) {
    const actual = measurement.sections[section];
    const ceiling = ceilings[section];
    if (actual.bytes > ceiling.maxBytes) {
      violations.push({
        kind: "bytes_exceeded",
        section,
        actual: actual.bytes,
        ceiling: ceiling.maxBytes,
        message: `${section} exceeded UTF-8 byte ceiling (${actual.bytes} > ${ceiling.maxBytes} bytes).`,
      });
    }
    if (actual.estimatedTokens > ceiling.maxEstimatedTokens) {
      violations.push({
        kind: "tokens_exceeded",
        section,
        actual: actual.estimatedTokens,
        ceiling: ceiling.maxEstimatedTokens,
        message: `${section} exceeded estimated token ceiling (${actual.estimatedTokens} > ${ceiling.maxEstimatedTokens} tokens).`,
      });
    }
  }

  for (const marker of measurement.leakedMinimalDynamicMarkers) {
    violations.push({
      kind: "forbidden_marker_leaked",
      section: "minimalDynamicAppend",
      marker,
      message: `minimalDynamicAppend leaked gated Turn-1 marker "${marker}".`,
    });
  }

  if (ceilings.requireEnableArtifactFalse && measurement.enableArtifactDefault) {
    violations.push({
      kind: "enable_artifact_default_enabled",
      section: "claudeSettings.enableArtifact",
      actual: true,
      ceiling: false,
      message:
        "ClaudeSettings default enableArtifact regressed to true (~19,700 extra Turn-1 tokens).",
    });
  }

  return { measurement, violations, ok: violations.length === 0 };
}
