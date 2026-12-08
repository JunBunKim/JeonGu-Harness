import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

// A copy of the live `orchestration-policy.json` (SHA-256 3c71ea35...); tests never read the live file.
export const LIVE_POLICY_JSON = `{
  "version": 1,
  "crossProviderOmittedModel": "refuse",
  "preserveSameInstanceInheritance": true,
  "preserveOptionClearing": true,
  "tiers": {
    "heavy-audit-creative": {
      "tier": 1,
      "description": "Heavy auditing, creative/innovation work, architecture, consequential cross-reviews",
      "models": {
        "claude": { "model": "claude-fable-5-2", "effort": "high" },
        "codex": { "model": "gpt-6.2-astra", "effort": "ultra" }
      }
    },
    "complex-execution": {
      "tier": 2,
      "description": "Complex instruction-following, multi-step execution, and bounded verification at faster pace",
      "models": {
        "claude": { "model": "claude-opus-5-5", "effort": "high" },
        "codex": { "model": "gpt-6.2-astra", "effort": "high" }
      }
    },
    "light-codex-and-gemini": {
      "tier": 3,
      "description": "Lightweight Codex tasks (always ultra) and all-around Gemini tasks",
      "models": {
        "codex": { "model": "gpt-6.2-sol", "effort": "ultra" },
        "gemini": { "model": "gemini-4-neon", "fallbackModel": "gemini-4-carbon", "effort": "medium" }
      }
    },
    "routine-and-probes": {
      "tier": 4,
      "description": "Routine boilerplate/fixtures and trivial probes or verification checks",
      "models": {
        "routineClaude": { "model": "claude-sonnet-5-5", "effort": "medium" },
        "probeClaude": { "model": "claude-haiku-5-5", "effort": "low" }
      }
    }
  },
  "models": {
    "claude-fable-5-2": {
      "providerDriver": "claudeAgent",
      "effortOption": "effort",
      "defaultEffort": "high",
      "allowedEfforts": ["high", "xhigh", "max"],
      "tier": 1
    },
    "claude-opus-5-5": {
      "providerDriver": "claudeAgent",
      "effortOption": "effort",
      "defaultEffort": "high",
      "allowedEfforts": ["medium", "high", "xhigh"],
      "tier": 2
    },
    "claude-sonnet-5-5": {
      "providerDriver": "claudeAgent",
      "effortOption": "effort",
      "defaultEffort": "medium",
      "allowedEfforts": ["low", "medium", "high"],
      "tier": 4
    },
    "claude-haiku-5-5": {
      "providerDriver": "claudeAgent",
      "effortOption": "effort",
      "defaultEffort": "low",
      "allowedEfforts": ["low", "medium"],
      "tier": 4
    },
    "gpt-6.2-astra": {
      "providerDriver": "codex",
      "effortOption": "reasoningEffort",
      "defaultEffort": null,
      "requireExplicitEffort": true,
      "allowedEfforts": ["high", "ultra"],
      "tier": "1-2"
    },
    "gpt-6.2-sol": {
      "providerDriver": "codex",
      "effortOption": "reasoningEffort",
      "defaultEffort": "ultra",
      "lockedEffort": "ultra",
      "allowedEfforts": ["ultra"],
      "tier": 3
    }
  },
  "headroom": {
    "lowHeavySessionsFloor": 2,
    "uncalibratedLowPctFloor": 5,
    "minCalibrationSpanPct": 5,
    "minCalibrationIntervals": 3,
    "preferAccountSwitchOverTier1Downgrade": true
  }
}
`;

export type RawPolicy = { models: Record<string, Record<string, unknown>> };
export const rawLivePolicy = (): RawPolicy => JSON.parse(LIVE_POLICY_JSON);

export const editRow = (raw: RawPolicy, slug: string, edit: Record<string, unknown>) => {
  raw.models[slug] = { ...raw.models[slug], ...edit };
};

const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Writes edited copies of the live policy to `path`. Each write gets a later mtime than the last,
 * so a reader's reload never depends on timer resolution.
 */
export const makePolicyWriter = (path: string) => {
  // Seconds, as `fs.utimes` reads a number.
  let stamp = 1_767_225_600;
  return (edit: (raw: RawPolicy) => void = () => {}) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const raw = rawLivePolicy();
      edit(raw);
      yield* fileSystem.writeFileString(path, yield* encodePolicyJson(raw));
      stamp += 60;
      yield* fileSystem.utimes(path, stamp, stamp);
    });
};
