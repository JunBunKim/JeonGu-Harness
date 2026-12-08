import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  type ProviderOptionSelection,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import {
  checkDelegatedRun,
  decideDispatch,
  decodeDispatchPolicy,
  DispatchPolicyReader,
  isAppOwnedDelegatedChild,
  layerFromPath,
  unnamedSwitchRefusal,
} from "./DispatchPolicy.ts";

// A copy of the live `orchestration-policy.json` (SHA-256 3c71ea35...); tests never read the live file.
const LIVE_POLICY_JSON = `{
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

type RawPolicy = { models: Record<string, Record<string, unknown>> };
const rawLivePolicy = (): RawPolicy => JSON.parse(LIVE_POLICY_JSON);

const editRow = (raw: RawPolicy, slug: string, edit: Record<string, unknown>) => {
  raw.models[slug] = { ...raw.models[slug], ...edit };
};

const livePolicy = () => {
  const policy = decodeDispatchPolicy(rawLivePolicy());
  if (!policy) throw new Error("the live policy copy must decode");
  return policy;
};

type DecideInput = Parameters<typeof decideDispatch>[0];

const codexTarget = (model: string, overrides: Partial<DecideInput> = {}): DecideInput => ({
  policy: livePolicy(),
  driver: "codex",
  instanceId: "codex",
  model,
  canonicalModel: model,
  options: undefined,
  explicitOptionIds: new Set(),
  genuineInheritance: true,
  reasoningOptionId: "reasoningEffort",
  canFill: () => true,
  ...overrides,
});

const claudeTarget = (model: string, overrides: Partial<DecideInput> = {}): DecideInput => ({
  ...codexTarget(model),
  driver: "claudeAgent",
  instanceId: "claudeAgent",
  reasoningOptionId: "effort",
  ...overrides,
});

const effort = (value: string): ProviderOptionSelection => ({ id: "reasoningEffort", value });
const explicitEffort = new Set(["reasoningEffort"]);

type Expected =
  | {
      readonly kind: "accept";
      readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
      readonly effort: { readonly id: string; readonly value: string } | null;
      readonly effortSource: "explicit" | "inherited" | "policy-default" | "provider-default";
      readonly model?: string;
      readonly warns?: boolean;
    }
  | { readonly kind: "refuse"; readonly includes: ReadonlyArray<string> };

const decideRows: ReadonlyArray<readonly [string, DecideInput, Expected]> = [
  [
    "Sol with no options is filled with ultra",
    codexTarget("gpt-6.2-sol"),
    {
      kind: "accept",
      options: [effort("ultra")],
      effort: { id: "reasoningEffort", value: "ultra" },
      effortSource: "policy-default",
    },
  ],
  [
    "Sol explicit medium is refused",
    codexTarget("gpt-6.2-sol", { options: [effort("medium")], explicitOptionIds: explicitEffort }),
    {
      kind: "refuse",
      includes: ['gpt-6.2-sol runs only at reasoningEffort "ultra"', 'reasoningEffort: "ultra"'],
    },
  ],
  [
    "Sol inherited medium is refused",
    codexTarget("gpt-6.2-sol", { options: [effort("medium")] }),
    { kind: "refuse", includes: ['reasoningEffort: "ultra"'] },
  ],
  [
    "Sol is refused when its model list does not offer ultra",
    codexTarget("gpt-6.2-sol", { canFill: () => false }),
    {
      kind: "refuse",
      includes: ['gpt-6.2-sol cannot run at reasoningEffort "ultra" on codex', "does not offer it"],
    },
  ],
  [
    "Opus with no options is filled with high",
    claudeTarget("claude-opus-5-5"),
    {
      kind: "accept",
      options: [{ id: "effort", value: "high" }],
      effort: { id: "effort", value: "high" },
      effortSource: "policy-default",
    },
  ],
  [
    "Opus explicit low is kept",
    claudeTarget("claude-opus-5-5", {
      options: [{ id: "effort", value: "low" }],
      explicitOptionIds: new Set(["effort"]),
    }),
    {
      kind: "accept",
      options: [{ id: "effort", value: "low" }],
      effort: { id: "effort", value: "low" },
      effortSource: "explicit",
    },
  ],
  [
    "Opus without high in its model list runs at the provider default, with a warning",
    claudeTarget("claude-opus-5-5", { canFill: () => false }),
    {
      kind: "accept",
      options: undefined,
      effort: null,
      effortSource: "provider-default",
      warns: true,
    },
  ],
  [
    "Astra with no options is refused",
    codexTarget("gpt-6.2-astra"),
    {
      kind: "refuse",
      includes: [
        "gpt-6.2-astra needs an explicit target.options.reasoningEffort",
        '"high"',
        '"ultra"',
      ],
    },
  ],
  [
    "Astra explicit medium is refused",
    codexTarget("gpt-6.2-astra", {
      options: [effort("medium")],
      explicitOptionIds: explicitEffort,
    }),
    {
      kind: "refuse",
      includes: ['gpt-6.2-astra runs at reasoningEffort "high" or "ultra", not "medium"'],
    },
  ],
  [
    "Astra explicit high is accepted",
    codexTarget("gpt-6.2-astra", { options: [effort("high")], explicitOptionIds: explicitEffort }),
    {
      kind: "accept",
      options: [effort("high")],
      effort: { id: "reasoningEffort", value: "high" },
      effortSource: "explicit",
    },
  ],
  [
    "Astra explicit ultra is accepted",
    codexTarget("gpt-6.2-astra", { options: [effort("ultra")], explicitOptionIds: explicitEffort }),
    {
      kind: "accept",
      options: [effort("ultra")],
      effort: { id: "reasoningEffort", value: "ultra" },
      effortSource: "explicit",
    },
  ],
  [
    "Astra medium genuinely inherited is accepted",
    codexTarget("gpt-6.2-astra", { options: [effort("medium")] }),
    {
      kind: "accept",
      options: [effort("medium")],
      effort: { id: "reasoningEffort", value: "medium" },
      effortSource: "inherited",
    },
  ],
  [
    "Astra medium carried to another machine is refused",
    codexTarget("gpt-6.2-astra", { options: [effort("medium")], genuineInheritance: false }),
    { kind: "refuse", includes: ["needs an explicit target.options.reasoningEffort"] },
  ],
  [
    "Astra high carried to another machine is refused",
    codexTarget("gpt-6.2-astra", { options: [effort("high")], genuineInheritance: false }),
    { kind: "refuse", includes: ["needs an explicit target.options.reasoningEffort"] },
  ],
  [
    "Astra explicit high sent to another machine is accepted",
    codexTarget("gpt-6.2-astra", {
      options: [effort("high")],
      explicitOptionIds: explicitEffort,
      genuineInheritance: false,
    }),
    {
      kind: "accept",
      options: [effort("high")],
      effort: { id: "reasoningEffort", value: "high" },
      effortSource: "explicit",
    },
  ],
  [
    "an unlisted model is unchanged",
    {
      ...codexTarget("gemini-4-neon"),
      driver: "antigravity",
      instanceId: "antigravity",
      reasoningOptionId: undefined,
    },
    { kind: "accept", options: undefined, effort: null, effortSource: "provider-default" },
  ],
  [
    "an alias the caller resolved to gpt-6.2-sol is held as Sol",
    codexTarget("sol", { canonicalModel: "gpt-6.2-sol" }),
    {
      kind: "accept",
      options: [effort("ultra")],
      effort: { id: "reasoningEffort", value: "ultra" },
      effortSource: "policy-default",
      model: "sol",
    },
  ],
  [
    "a row for another driver does not apply",
    claudeTarget("claude-opus-5-5", { driver: "opencode", reasoningOptionId: undefined }),
    { kind: "accept", options: undefined, effort: null, effortSource: "provider-default" },
  ],
  [
    "serviceTier is kept beside a filled effort",
    codexTarget("gpt-6.2-sol", { options: [{ id: "serviceTier", value: "fast" }] }),
    {
      kind: "accept",
      options: [{ id: "serviceTier", value: "fast" }, effort("ultra")],
      effort: { id: "reasoningEffort", value: "ultra" },
      effortSource: "policy-default",
    },
  ],
  [
    "with no policy an effort is recorded as the caller set it",
    codexTarget("gpt-6.2-sol", {
      policy: undefined,
      options: [effort("medium")],
      explicitOptionIds: explicitEffort,
    }),
    {
      kind: "accept",
      options: [effort("medium")],
      effort: { id: "reasoningEffort", value: "medium" },
      effortSource: "explicit",
    },
  ],
];

const selection = (
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection>,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
  ...(options ? { options } : {}),
});

type RunInput = Parameters<typeof checkDelegatedRun>[0];

const run = (
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  accepted: RunInput["accepted"],
): RunInput => ({
  policy: livePolicy(),
  driver: "codex",
  canonicalModel: model,
  selection: selection(model, options),
  accepted,
});

const astraMedium = [effort("medium"), { id: "serviceTier", value: "fast" }];

const runRows: ReadonlyArray<readonly [string, RunInput, string | undefined]> = [
  ["Sol at medium fails", run("gpt-6.2-sol", [effort("medium")], undefined), "reasoningEffort"],
  ["Sol at ultra passes", run("gpt-6.2-sol", [effort("ultra")], undefined), undefined],
  ["Astra with no effort fails", run("gpt-6.2-astra", undefined, undefined), "gpt-6.2-astra"],
  [
    "Astra medium accepted as inherited passes, whatever the option order",
    run("gpt-6.2-astra", [...astraMedium].reverse(), {
      selection: selection("gpt-6.2-astra", astraMedium),
      effortSource: "inherited",
    }),
    undefined,
  ],
  [
    "Astra medium that differs from the inherited selection fails",
    run("gpt-6.2-astra", [effort("medium")], {
      selection: selection("gpt-6.2-astra", astraMedium),
      effortSource: "inherited",
    }),
    '"medium"',
  ],
  [
    "Astra medium accepted as explicit while no policy was loaded fails",
    run("gpt-6.2-astra", astraMedium, {
      selection: selection("gpt-6.2-astra", astraMedium),
      effortSource: "explicit",
    }),
    '"medium"',
  ],
  [
    "Astra medium on a task from before the patch fails",
    run("gpt-6.2-astra", astraMedium, undefined),
    '"medium"',
  ],
  ["Astra high passes", run("gpt-6.2-astra", [effort("high")], undefined), undefined],
  ["an unlisted model passes", run("gpt-5.5-legacy", [effort("low")], undefined), undefined],
];

const lineage = (relationshipToParent: "fork" | "subagent" | null, workflowStep?: boolean) => ({
  parentThreadId: relationshipToParent ? ThreadId.make("parent") : null,
  relationshipToParent,
  rootThreadId: ThreadId.make("root"),
  ...(workflowStep === undefined ? {} : { workflowStep }),
});

type ThreadShape = Parameters<typeof isAppOwnedDelegatedChild>[0];

const childRows: ReadonlyArray<readonly [string, ThreadShape, boolean]> = [
  ["an MCP subagent", { lineage: lineage("subagent"), creationSource: "mcp" }, true],
  [
    "a thread delegated from a linked environment",
    {
      lineage: lineage(null),
      creationSource: "mcp",
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("sender"),
        title: "Sender",
      },
    },
    true,
  ],
  ["a fork", { lineage: lineage("fork"), creationSource: "mcp" }, false],
  [
    "a provider-native subagent",
    { lineage: lineage("subagent"), creationSource: "provider" },
    false,
  ],
  ["a workflow step", { lineage: lineage("subagent", true), creationSource: "mcp" }, false],
  ["a top-level thread", { lineage: lineage(null), creationSource: "web" }, false],
];

describe("DispatchPolicy", () => {
  it.each(decideRows)("decideDispatch: %s", (_name, input, expected) => {
    const result = decideDispatch(input);
    if (expected.kind === "refuse") {
      assert.strictEqual(result.kind, "refuse");
      if (result.kind !== "refuse") return;
      for (const fragment of expected.includes) assert.include(result.message, fragment);
      return;
    }
    assert.strictEqual(result.kind, "accept", result.kind === "refuse" ? result.message : "");
    if (result.kind !== "accept") return;
    assert.deepStrictEqual(result.options, expected.options);
    assert.deepStrictEqual(result.dispatch, {
      model: expected.model ?? input.model,
      effort: expected.effort,
      effortSource: expected.effortSource,
    });
    assert.strictEqual(result.warning !== undefined, expected.warns === true);
  });

  it("unnamedSwitchRefusal lists the instance's choices when the policy refuses", () => {
    assert.strictEqual(
      unnamedSwitchRefusal(livePolicy(), "claudeAgent", ["claude-opus-5-5", "claude-fable-5-2"]),
      "Name target.model when delegating to claudeAgent. Choices: claude-opus-5-5, claude-fable-5-2.",
    );
    assert.strictEqual(
      unnamedSwitchRefusal(undefined, "claudeAgent", ["claude-opus-5-5"]),
      undefined,
    );
    const upstream = { ...livePolicy(), crossProviderOmittedModel: "upstream" as const };
    assert.strictEqual(
      unnamedSwitchRefusal(upstream, "claudeAgent", ["claude-opus-5-5"]),
      undefined,
    );
  });

  it.each(runRows)("checkDelegatedRun: %s", (_name, input, refusalFragment) => {
    const refusal = checkDelegatedRun(input);
    if (refusalFragment === undefined) {
      assert.strictEqual(refusal, undefined);
    } else {
      assert.isString(refusal);
      assert.include(refusal ?? "", refusalFragment);
    }
  });

  it.each(childRows)("isAppOwnedDelegatedChild: %s", (_name, thread, expected) => {
    assert.strictEqual(isAppOwnedDelegatedChild(thread), expected);
  });

  it("decoding rejects a row that lists an allowed effort twice", () => {
    const raw = rawLivePolicy();
    editRow(raw, "claude-opus-5-5", { allowedEfforts: ["medium", "high", "high"] });
    assert.strictEqual(decodeDispatchPolicy(raw), undefined);
  });

  it.effect("reloads on change and falls back on a bad row", () => {
    const warnings: Array<string> = [];
    const infos: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      const text = Array.isArray(message) ? message.join(" ") : String(message);
      if (logLevel === "Warn") warnings.push(text);
      if (logLevel === "Info") infos.push(text);
    });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-dispatch-policy-",
      });
      const policyPath = path.join(directory, "orchestration-policy.json");
      // Seconds, as `fs.utimes` reads a number.
      let stamp = 1_767_225_600;
      const writePolicy = (edit: (raw: RawPolicy) => void) =>
        Effect.gen(function* () {
          const raw = rawLivePolicy();
          edit(raw);
          yield* fileSystem.writeFileString(policyPath, JSON.stringify(raw, null, 2));
          // A distinct mtime per write, so a reload never depends on timer resolution.
          stamp += 60;
          yield* fileSystem.utimes(policyPath, stamp, stamp);
        });

      yield* Effect.gen(function* () {
        const reader = yield* DispatchPolicyReader;

        const missing = yield* reader.read;
        assert.strictEqual(missing, undefined);
        assert.strictEqual(warnings.length, 1);
        yield* reader.read;
        assert.strictEqual(warnings.length, 1);

        yield* writePolicy(() => {});
        const live = yield* reader.read;
        assert.isDefined(live);
        assert.strictEqual(live?.crossProviderOmittedModel, "refuse");
        assert.strictEqual(live?.models.size, 6);
        for (const slug of [
          "claude-fable-5-2",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
          "gpt-6.2-sol",
        ]) {
          assert.strictEqual(live?.models.get(slug)?.requireExplicitEffort, false, slug);
        }
        assert.strictEqual(live?.models.get("gpt-6.2-astra")?.requireExplicitEffort, true);
        assert.strictEqual(live?.models.get("gpt-6.2-sol")?.lockedEffort, "ultra");
        assert.strictEqual(infos.length, 1);
        assert.include(infos[0] ?? "", policyPath);

        yield* writePolicy((raw) => {
          editRow(raw, "claude-opus-5-5", { defaultEffort: "xhigh" });
        });
        const edited = yield* reader.read;
        assert.strictEqual(edited?.models.get("claude-opus-5-5")?.defaultEffort, "xhigh");
        const opus = decideDispatch(claudeTarget("claude-opus-5-5", { policy: edited }));
        assert.deepStrictEqual(opus.kind === "accept" ? opus.options : undefined, [
          { id: "effort", value: "xhigh" },
        ]);
        assert.strictEqual(infos.length, 2);

        yield* writePolicy((raw) => {
          editRow(raw, "claude-opus-5-5", { effortOption: "efort" });
        });
        assert.strictEqual(yield* reader.read, undefined);
        assert.strictEqual(warnings.length, 2);
        assert.strictEqual(yield* reader.read, undefined);
        assert.strictEqual(warnings.length, 2);
        const upstream = decideDispatch(claudeTarget("claude-opus-5-5", { policy: undefined }));
        assert.deepStrictEqual(
          upstream.kind === "accept" ? upstream.dispatch.effortSource : upstream.kind,
          "provider-default",
        );

        yield* writePolicy((raw) => {
          editRow(raw, "gpt-6.2-astra", { allowedEfforts: ["high", "ultra", "high"] });
        });
        assert.strictEqual(yield* reader.read, undefined);
        assert.strictEqual(warnings.length, 3);

        yield* fileSystem.remove(policyPath);
        assert.strictEqual(yield* reader.read, undefined);
        assert.strictEqual(warnings.length, 4);
        yield* reader.read;
        assert.strictEqual(warnings.length, 4);
      }).pipe(Effect.provide(layerFromPath(policyPath)));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });
});
