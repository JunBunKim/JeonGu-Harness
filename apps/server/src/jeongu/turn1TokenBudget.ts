import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";

const DYNAMIC_SECTIONS = ["minimalDynamicAppend", "minimalDynamicAppendWithoutMcp"] as const;
const SECTION_NAMES = [
  "systemPrompt",
  "memoryCue",
  ...DYNAMIC_SECTIONS,
  "combinedCustomTurn1Prompt",
  "combinedCustomTurn1PromptWithoutMcp",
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
  Record<Exclude<Turn1SectionName, "combinedCustomTurn1PromptWithoutMcp">, Turn1SectionCeiling>
> {
  readonly requireEnableArtifactFalse: boolean;
  readonly forbiddenMinimalDynamicMarkers: ReadonlyArray<string>;
}

export interface Turn1PromptBudgetInput extends Readonly<Record<Turn1SectionName, string>> {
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
      readonly section: (typeof DYNAMIC_SECTIONS)[number];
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

// Allow ~10% growth from Claude's 5,029 B / 487 B appends (MCP on / off)
// and 8,103 B custom prompt with MCP on and optional capabilities off.
export const TURN1_TOKEN_CEILINGS: Turn1TokenCeilings = {
  systemPrompt: { maxBytes: 2_760, maxEstimatedTokens: 690 },
  memoryCue: { maxBytes: 620, maxEstimatedTokens: 155 },
  minimalDynamicAppend: { maxBytes: 5_600, maxEstimatedTokens: 1_400 },
  minimalDynamicAppendWithoutMcp: { maxBytes: 532, maxEstimatedTokens: 133 },
  combinedCustomTurn1Prompt: { maxBytes: 8_900, maxEstimatedTokens: 2_225 },
  requireEnableArtifactFalse: true,
  forbiddenMinimalDynamicMarkers: FORBIDDEN_MINIMAL_DYNAMIC_MARKERS,
};

const textEncoder = new TextEncoder();
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

export function measureUtf8Text(text: string): Turn1SizeMeasurement {
  const bytes = textEncoder.encode(text).length;
  return { bytes, estimatedTokens: Math.ceil(bytes / 4) };
}

export function buildMinimalClaudeDynamicAppend(
  systemPromptFileText: string,
  { mcp = true, optionalCapabilities = false } = {},
) {
  const options = {
    modelSelection: { instanceId: CLAUDE_DEFAULT_INSTANCE_ID, model: "claude-opus-5-5" },
    nativeThreadId: "turn-1-budget",
    resume: false,
    cwd: null,
    mcpServers: mcp ? { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } } : undefined,
    agentFeedback: "off",
    browserToolsAvailable: optionalCapabilities,
    deviceToolsAvailable: optionalCapabilities,
    homeWidgetsAvailable: optionalCapabilities,
    peerLinksAvailable: optionalCapabilities,
    pullRequestLinking: optionalCapabilities,
  } satisfies Parameters<typeof makeClaudeQueryOptions>[0];
  const preset = makeClaudeQueryOptions(options).systemPrompt;
  const custom = makeClaudeQueryOptions({ ...options, systemPromptFileText }).systemPrompt;
  if (
    typeof preset !== "object" ||
    !("type" in preset) ||
    preset.type !== "preset" ||
    !preset.append ||
    typeof custom !== "object" ||
    !("type" in custom) ||
    custom.type !== "custom" ||
    !Array.isArray(custom.prompt) ||
    custom.prompt.length !== 3 ||
    custom.prompt[1] !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY
  ) {
    throw new Error("Expected Claude preset append and custom Turn-1 prompt blocks");
  }
  // The SDK boundary marks the cache split. Only the text blocks reach the model.
  return {
    append: preset.append,
    combinedCustomTurn1Prompt: custom.prompt.filter((_, index) => index !== 1).join("\n\n"),
  };
}

export function decodeDefaultClaudeSettings(): ClaudeSettings {
  return decodeClaudeSettings({});
}

export function measureTurn1PromptBudget(
  input: Turn1PromptBudgetInput,
  forbiddenMarkers: ReadonlyArray<string> = FORBIDDEN_MINIMAL_DYNAMIC_MARKERS,
): Turn1PromptBudgetMeasurement {
  return {
    sections: {
      systemPrompt: measureUtf8Text(input.systemPrompt),
      memoryCue: measureUtf8Text(input.memoryCue),
      minimalDynamicAppend: measureUtf8Text(input.minimalDynamicAppend),
      minimalDynamicAppendWithoutMcp: measureUtf8Text(input.minimalDynamicAppendWithoutMcp),
      combinedCustomTurn1Prompt: measureUtf8Text(input.combinedCustomTurn1Prompt),
      combinedCustomTurn1PromptWithoutMcp: measureUtf8Text(
        input.combinedCustomTurn1PromptWithoutMcp,
      ),
    },
    enableArtifactDefault: input.enableArtifactDefault,
    leakedMinimalDynamicMarkers: forbiddenMarkers.filter((marker) =>
      DYNAMIC_SECTIONS.some((section) => input[section].includes(marker)),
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
    const ceiling =
      section === "combinedCustomTurn1PromptWithoutMcp"
        ? ceilings.combinedCustomTurn1Prompt
        : ceilings[section];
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
    for (const section of DYNAMIC_SECTIONS) {
      if (input[section].includes(marker)) {
        violations.push({
          kind: "forbidden_marker_leaked",
          section,
          marker,
          message: `${section} leaked gated Turn-1 marker "${marker}".`,
        });
      }
    }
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
