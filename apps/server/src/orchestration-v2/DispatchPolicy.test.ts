import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL, type ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";

import {
  checkDelegatedRun,
  checkTurnStartModelPolicy,
  decideDispatch,
  decodeDispatchPolicy,
  delegatedRunNeedsAcceptedTask,
  type DispatchPolicy,
  DispatchPolicyReader,
  isAppOwnedDelegatedChild,
  isWorkflowAgentThread,
  layerFromPath,
  layerUncheckedForTest,
  policyModel,
  reconcileRemoteDispatch,
  resolveDispatchPolicy,
  unnamedSwitchRefusal,
} from "./DispatchPolicy.ts";
import { classifyProviderQuota } from "./DispatchQuota.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  editRow,
  layerPolicyFile,
  makePolicyWriter,
  rawLivePolicy,
  rawTieredPolicy,
} from "../../testkit/DispatchPolicyFixture.ts";

const readLoaded = (r: Parameters<typeof resolveDispatchPolicy>[0]) =>
  Effect.map(r.read, (s) => (s.kind === "Loaded" ? s.policy : undefined));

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
    "a conflicting second option cannot override the effort lock",
    codexTarget("gpt-6.2-sol", { options: [effort("ultra"), effort("medium")] }),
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

// Only an effort outside `allowedEfforts` on a row requiring an explicit one can be exempt (D6).
const acceptedTaskRows: ReadonlyArray<readonly [string, string, ModelSelection, boolean]> = [
  ["Astra medium", "gpt-6.2-astra", selection("gpt-6.2-astra", [effort("medium")]), true],
  ["Astra high", "gpt-6.2-astra", selection("gpt-6.2-astra", [effort("high")]), false],
  ["Astra with no effort", "gpt-6.2-astra", selection("gpt-6.2-astra"), false],
  ["Sol medium", "gpt-6.2-sol", selection("gpt-6.2-sol", [effort("medium")]), false],
  [
    "Opus low",
    "claude-opus-5-5",
    { ...selection("claude-opus-5-5"), options: [{ id: "effort", value: "low" }] },
    false,
  ],
  ["an unlisted model", "gpt-5.5-legacy", selection("gpt-5.5-legacy", [effort("low")]), false],
];

// The 6.3 Astra row as the policy writes it; Persistent is a separate opt-in the old server ignores.
const ASTRA_63 = "gpt-6.3-astra";
const rawWithAstra63 = (edits: Record<string, Record<string, unknown>> = {}) => {
  const raw = rawLivePolicy();
  editRow(raw, ASTRA_63, {
    providerDriver: "codex",
    effortOption: "reasoningEffort",
    defaultEffort: null,
    requireExplicitEffort: true,
    allowedEfforts: ["high", "ultra"],
    tier: "1-2",
  });
  for (const [slug, edit] of Object.entries(edits)) editRow(raw, slug, edit);
  return raw;
};
const decodeOrThrow = (raw: unknown) => {
  const policy = decodeDispatchPolicy(raw);
  if (!policy) throw new Error("the policy must decode");
  return policy;
};
const persistentOn = () => decodeOrThrow(rawWithAstra63({ [ASTRA_63]: { allowPersistent: true } }));
const persistentOff = () => decodeOrThrow(rawWithAstra63());

const persistentDecideRows: ReadonlyArray<readonly [string, DecideInput, Expected]> = [
  [
    "6.3 explicit persistent is accepted when the 6.3 row opts in",
    codexTarget(ASTRA_63, {
      policy: persistentOn(),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    {
      kind: "accept",
      options: [effort("persistent")],
      effort: { id: "reasoningEffort", value: "persistent" },
      effortSource: "explicit",
    },
  ],
  [
    "6.3 explicit persistent is refused without the opt-in",
    codexTarget(ASTRA_63, {
      policy: persistentOff(),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    { kind: "refuse", includes: ['runs at reasoningEffort "high" or "ultra", not "persistent"'] },
  ],
  [
    "6.3 explicit persistent is refused when the opt-in is not literally true",
    codexTarget(ASTRA_63, {
      policy: decodeOrThrow(rawWithAstra63({ [ASTRA_63]: { allowPersistent: "true" } })),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    { kind: "refuse", includes: ['not "persistent"'] },
  ],
  [
    "6.3 with the opt-in still refuses explicit medium, and names persistent as a choice",
    codexTarget(ASTRA_63, {
      policy: persistentOn(),
      options: [effort("medium")],
      explicitOptionIds: explicitEffort,
    }),
    {
      kind: "refuse",
      includes: ['runs at reasoningEffort "high" or "ultra" or "persistent", not "medium"'],
    },
  ],
  [
    "6.3 with the opt-in still refuses a missing effort",
    codexTarget(ASTRA_63, { policy: persistentOn() }),
    {
      kind: "refuse",
      includes: ["gpt-6.3-astra needs an explicit target.options.reasoningEffort"],
    },
  ],
  [
    "6.3 with the opt-in still accepts explicit high",
    codexTarget(ASTRA_63, {
      policy: persistentOn(),
      options: [effort("high")],
      explicitOptionIds: explicitEffort,
    }),
    {
      kind: "accept",
      options: [effort("high")],
      effort: { id: "reasoningEffort", value: "high" },
      effortSource: "explicit",
    },
  ],
  [
    "6.3 with the opt-in refuses persistent carried to another machine",
    codexTarget(ASTRA_63, {
      policy: persistentOn(),
      options: [effort("persistent")],
      genuineInheritance: false,
    }),
    { kind: "refuse", includes: ["needs an explicit target.options.reasoningEffort"] },
  ],
  [
    "6.3 without the opt-in keeps a genuinely inherited persistent as inherited",
    codexTarget(ASTRA_63, { policy: persistentOff(), options: [effort("persistent")] }),
    {
      kind: "accept",
      options: [effort("persistent")],
      effort: { id: "reasoningEffort", value: "persistent" },
      effortSource: "inherited",
    },
  ],
  [
    "an opt-in on 6.2 Astra does not allow persistent there",
    codexTarget("gpt-6.2-astra", {
      policy: decodeOrThrow(rawWithAstra63({ "gpt-6.2-astra": { allowPersistent: true } })),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    { kind: "refuse", includes: ['gpt-6.2-astra runs at reasoningEffort "high" or "ultra"'] },
  ],
  [
    "the 6.3 opt-in does not allow persistent on 6.2 Astra",
    codexTarget("gpt-6.2-astra", {
      policy: persistentOn(),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    { kind: "refuse", includes: ['gpt-6.2-astra runs at reasoningEffort "high" or "ultra"'] },
  ],
  [
    "an opt-in on Sol leaves Sol locked to ultra",
    codexTarget("gpt-6.2-sol", {
      policy: decodeOrThrow(rawWithAstra63({ "gpt-6.2-sol": { allowPersistent: true } })),
      options: [effort("persistent")],
      explicitOptionIds: explicitEffort,
    }),
    { kind: "refuse", includes: ['gpt-6.2-sol runs only at reasoningEffort "ultra"'] },
  ],
  [
    "an opt-in on Sol still fills Sol with ultra",
    codexTarget("gpt-6.2-sol", {
      policy: decodeOrThrow(rawWithAstra63({ "gpt-6.2-sol": { allowPersistent: true } })),
    }),
    {
      kind: "accept",
      options: [effort("ultra")],
      effort: { id: "reasoningEffort", value: "ultra" },
      effortSource: "policy-default",
    },
  ],
  [
    "the 6.3 opt-in applies only to the codex driver",
    {
      ...codexTarget(ASTRA_63, {
        policy: persistentOn(),
        options: [effort("persistent")],
        explicitOptionIds: explicitEffort,
      }),
      driver: "opencode",
    },
    {
      kind: "accept",
      options: [effort("persistent")],
      effort: { id: "reasoningEffort", value: "persistent" },
      effortSource: "explicit",
    },
  ],
];

const persistentRunRows: ReadonlyArray<readonly [string, RunInput, string | undefined]> = [
  [
    "6.3 persistent starts when the 6.3 row opts in",
    { ...run(ASTRA_63, [effort("persistent")], undefined), policy: persistentOn() },
    undefined,
  ],
  [
    "6.3 persistent does not start without the opt-in",
    { ...run(ASTRA_63, [effort("persistent")], undefined), policy: persistentOff() },
    'not "persistent"',
  ],
  [
    "6.3 persistent accepted as explicit while the opt-in was off does not start",
    {
      ...run(ASTRA_63, [effort("persistent")], {
        selection: selection(ASTRA_63, [effort("persistent")]),
        effortSource: "explicit",
      }),
      policy: persistentOff(),
    },
    'not "persistent"',
  ],
  [
    "6.3 persistent genuinely inherited at acceptance starts without the opt-in",
    {
      ...run(ASTRA_63, [effort("persistent")], {
        selection: selection(ASTRA_63, [effort("persistent")]),
        effortSource: "inherited",
      }),
      policy: persistentOff(),
    },
    undefined,
  ],
  [
    "6.3 with the opt-in still does not start at medium",
    { ...run(ASTRA_63, [effort("medium")], undefined), policy: persistentOn() },
    'or "persistent", not "medium"',
  ],
  [
    "6.3 with the opt-in still does not start without an effort",
    { ...run(ASTRA_63, undefined, undefined), policy: persistentOn() },
    "gpt-6.3-astra needs an explicit reasoningEffort",
  ],
  [
    "6.2 Astra persistent does not start under the 6.3 opt-in",
    { ...run("gpt-6.2-astra", [effort("persistent")], undefined), policy: persistentOn() },
    'gpt-6.2-astra runs at reasoningEffort "high" or "ultra", not "persistent"',
  ],
  [
    "Sol persistent does not start under an opt-in on Sol",
    {
      ...run("gpt-6.2-sol", [effort("persistent")], undefined),
      policy: decodeOrThrow(rawWithAstra63({ "gpt-6.2-sol": { allowPersistent: true } })),
    },
    'gpt-6.2-sol runs only at reasoningEffort "ultra"',
  ],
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

describe("classifyProviderQuota", () => {
  const checkedAt = "2026-06-17T00:00:00Z";
  const now = Date.parse(checkedAt);
  const w = (id: string, usedPercent: number): ServerProviderUsageWindow => ({
    id,
    kind: "weekly",
    label: id,
    usedPercent,
  });
  const entry = (slug: string, ...aliases: string[]) => ({
    slug,
    name: slug,
    aliases,
    isCustom: false,
    capabilities: null,
  });
  const provider = (
    driver: string,
    windows: ServerProviderUsageWindow[],
    models: ServerProvider["models"] = [],
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make("test"),
    driver: ProviderDriverKind.make(driver),
    checkedAt,
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    slashCommands: [],
    skills: [],
    models,
    usageLimits: { checkedAt, windows },
  });
  const states = (p: ServerProvider, ...models: string[]) =>
    [null, ...models].map((model) => classifyProviderQuota(p, [], now, model));

  it("keeps Antigravity families independent up to and including exhaustion", () => {
    const gemini = "gemini-4-neon";
    const gpt = "gpt-test";
    const models = [entry(gemini), entry(gpt)];
    for (const [used, expected] of [
      [80, "tight"],
      [96, "low"],
      [99, "low"],
      [100, "out"],
    ] as const) {
      const windows = [w("gemini-weekly", used), w("3p-weekly", 10)];
      const p = provider("antigravity", windows, models);
      assert.deepStrictEqual(states(p, gemini, gpt), ["full", expected, "full"]);
      assert.deepStrictEqual(states({ ...p, models: [] }), ["full"]);
    }
    for (const other of [w("3p-5h", 98), { ...w("3p-5h", 100), resetsAt: checkedAt }]) {
      const p = provider("antigravity", [other, w("gemini-5h", 5)], models);
      assert.strictEqual(classifyProviderQuota(p, [], now, gemini), "full");
    }
    const both = provider("antigravity", [w("3p-5h", 100), w("gemini-5h", 100)]);
    const orchestrator = "Orchestrator (Neon)";
    const catalog = [entry(gemini), entry("claude-opus-5-5"), entry(orchestrator)];
    const mixed = provider("antigravity", [w("gemini-5h", 100), w("3p-5h", 10)], catalog);
    assert.deepStrictEqual(
      {
        exhausted: states({ ...both, models: catalog }, orchestrator),
        noCatalog: states(both, "antigravity-default"),
        mixed: states(mixed, gemini, "GEMINI-4-NEON", "CLAUDE-OPUS-5-5", orchestrator),
      },
      {
        exhausted: ["out", "out"],
        noCatalog: ["out", "out"],
        mixed: ["full", "out", "out", "full", "out"],
      },
    );
  });

  it("composes Go, Console and per-model budgets before comparing alternatives", () => {
    const go = "opencode-go/a";
    const a = "opencode/a";
    const b = "opencode/b";
    const catalog = [entry(go), entry(a), entry(b)];
    const spent = w("go_monthly", 100);
    const first = { ...w("budget_a", 100), modelIds: [a] };
    const second = { ...w("budget_b", 20), modelIds: [b] };
    for (const [used, available] of [
      [100, "out"],
      [20, "full"],
    ] as const) {
      const wide = { ...w("console", used), providerIds: ["opencode"] };
      const p = provider("opencode", [spent, wide, first, second], catalog);
      assert.deepStrictEqual(states(p, go, a, b), [available, "out", "out", available]);
      assert.strictEqual(classifyProviderQuota({ ...p, models: [] }, [], now), available);
    }
    const unbudgeted = provider("opencode", [spent, first], catalog);
    assert.deepStrictEqual(states(unbudgeted, b), ["unknown", "unknown"]);
    const aggregate = [
      { ...w("unknown_model", 100), modelIds: [] },
      { ...w("unknown_provider", 100), providerIds: [] },
    ];
    assert.deepStrictEqual(states(provider("opencode", aggregate), b), ["unknown", "unknown"]);
    const mixed = provider("opencode", [...aggregate, second], catalog);
    assert.deepStrictEqual(states(mixed, b), ["full", "full"]);
  });

  it("uses the dispatch alias owner unless the slug is exact", () => {
    const p = provider(
      "opencode",
      [
        { ...w("budget_bar", 100), modelIds: ["bar"] },
        { ...w("budget_foo", 20), modelIds: ["foo"] },
      ],
      [entry("bar", "foo"), entry("foo")],
    );
    assert.strictEqual(policyModel(undefined, p, "Foo").canonicalModel, "bar");
    assert.strictEqual(policyModel(undefined, p, "foo").canonicalModel, "foo");
    assert.deepStrictEqual(states(p, "Foo", "foo"), ["full", "out", "full"]);
  });

  it("routes Claude aliases before comparing accounts and matching weekly scopes", () => {
    const opus = entry("claude-opus-5-5", "opus");
    const sonnet = entry("claude-sonnet-5-5");
    const windows = [w("five_hour", 5), w("monthly_spend", 100), w("seven_day_opus_5_5", 100)];
    const p = provider("claudeAgent", windows, [opus, sonnet]);
    assert.deepStrictEqual(states(p, "opus", sonnet.slug), ["full", "out", "full"]);
    assert.deepStrictEqual(states({ ...p, models: [opus] }), ["out"]);
    const origin = "https://hub.example";
    const hub = { ...p, auth: { ...p.auth, endpoint: origin } };
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Hub",
      origin,
      checkedAt,
      accounts: [opus, sonnet].map(({ slug }) => ({
        id: slug,
        driver: p.driver,
        models: [slug],
        usageLimits: { checkedAt, windows: [w("five_hour", slug === opus.slug ? 100 : 10)] },
      })),
    };
    assert.strictEqual(classifyProviderQuota(hub, [source], now, "opus"), "out");
    assert.strictEqual(classifyProviderQuota(hub, [source], now), "full");
    assert.strictEqual(classifyProviderQuota({ ...hub, models: [opus] }, [source], now), "out");
  });

  it("uses only reported Cursor pools and lets Auto fall back to API", () => {
    const auto = w("autoPercentUsed", 100);
    const api = w("apiPercentUsed", 100);
    const total = w("totalPercentUsed", 100);
    const cursor = (...windows: ServerProviderUsageWindow[]) =>
      states(provider("cursor", windows), "composer-2", "claude");
    assert.deepStrictEqual(cursor(auto), ["out", "out", "unknown"]);
    assert.deepStrictEqual(cursor(api), ["out", "out", "out"]);
    assert.deepStrictEqual(cursor(total), ["out", "out", "out"]);
    assert.deepStrictEqual(cursor(auto, { ...api, usedPercent: 85 }, total), [
      "tight",
      "tight",
      "tight",
    ]);
    assert.deepStrictEqual(cursor({ ...auto, usedPercent: 5 }, api, total), [
      "full",
      "full",
      "out",
    ]);
    assert.deepStrictEqual(cursor(auto, api, { ...total, usedPercent: 5 }), ["out", "out", "out"]);
  });

  it("prefers usable native data, otherwise the freshest HTTP match for this instance", () => {
    const p = provider("claudeAgent", [w("five_hour", 5)]);
    const http = (
      stamp: string,
      used: number,
      providerInstanceId = p.instanceId,
    ): UsageLimitSourceSnapshot => ({
      id: UsageLimitSourceId.make(stamp),
      label: "HTTP",
      kind: "http",
      checkedAt: stamp,
      accounts: [],
      quotaAccounts: [
        { id: "quota", label: "Quota", providerInstanceId, windows: [w("monthly", used)] },
      ],
    });
    const sources = [
      http("2026-06-16T00:00:00Z", 10),
      http(checkedAt, 100),
      http("2026-06-18T00:00:00Z", 10, ProviderInstanceId.make("other")),
    ];
    assert.strictEqual(classifyProviderQuota(p, sources, now), "full");
    for (const usageLimits of [
      undefined,
      { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
      { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      { checkedAt, windows: [], needsUsageAccess: true },
    ] as const) {
      assert.strictEqual(classifyProviderQuota({ ...p, usageLimits }, sources, now), "out");
      assert.strictEqual(classifyProviderQuota({ ...p, usageLimits }, [], now), "unknown");
    }
  });

  it("distinguishes missing and expired evidence from a hard zero cap", () => {
    const empty = provider("codex", []);
    const capped = { ...empty, usageLimits: { checkedAt, windows: [], zeroSpendCap: true } };
    const expired = provider("codex", [{ ...w("primary", 100), resetsAt: checkedAt }]);
    assert.deepStrictEqual(
      [empty, expired, capped].map((p) => classifyProviderQuota(p, [], now)),
      ["unknown", "unknown", "out"],
    );
  });
});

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

  it.each(acceptedTaskRows)(
    "delegatedRunNeedsAcceptedTask: %s",
    (_name, slug, runSelection, expected) => {
      assert.strictEqual(
        delegatedRunNeedsAcceptedTask(livePolicy().models.get(slug), runSelection),
        expected,
      );
    },
  );

  it("policyModel resolves an alias in the catalog it is given, for that driver only", () => {
    const models = [{ slug: "gpt-6.2-sol", aliases: ["Sol-Latest"] }, { slug: "sol-custom" }];
    const codex = { driver: "codex", models };
    assert.deepStrictEqual(policyModel(livePolicy(), codex, "sol-latest"), {
      canonicalModel: "gpt-6.2-sol",
      row: livePolicy().models.get("gpt-6.2-sol"),
    });
    assert.deepStrictEqual(policyModel(livePolicy(), codex, "sol-custom"), {
      canonicalModel: "sol-custom",
      row: undefined,
    });
    assert.deepStrictEqual(
      policyModel(livePolicy(), { driver: "opencode", models }, "sol-latest"),
      {
        canonicalModel: "gpt-6.2-sol",
        row: undefined,
      },
    );
    assert.strictEqual(policyModel(undefined, codex, "gpt-6.2-sol").row, undefined);
  });

  it.each(childRows)("isAppOwnedDelegatedChild: %s", (_name, thread, expected) => {
    assert.strictEqual(isAppOwnedDelegatedChild(thread), expected);
  });

  it("isWorkflowAgentThread identifies workflowRun and lineage.workflowStep threads", () => {
    const workflowRun = {
      environmentId: EnvironmentId.make("env-local"),
      runId: "r",
      workflow: "w",
      step: "s",
    };
    assert.isTrue(isWorkflowAgentThread({ lineage: lineage(null), workflowRun }));
    assert.isTrue(isWorkflowAgentThread({ lineage: lineage("subagent", true) }));
    assert.isFalse(isWorkflowAgentThread({ lineage: lineage("subagent") }));
    assert.isFalse(isWorkflowAgentThread({ lineage: lineage(null) }));
  });

  it.each(persistentDecideRows)("decideDispatch Persistent: %s", (_name, input, expected) => {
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
  });

  it.each(persistentRunRows)("checkDelegatedRun Persistent: %s", (_name, input, fragment) => {
    const refusal = checkDelegatedRun(input);
    if (fragment === undefined) {
      assert.strictEqual(refusal, undefined);
    } else {
      assert.isString(refusal);
      assert.include(refusal ?? "", fragment);
    }
  });

  it("an opt-in, valid or malformed, never makes a valid policy file invalid", () => {
    for (const allowPersistent of [true, false, "true", 1, null, { on: true }]) {
      for (const slug of [ASTRA_63, "gpt-6.2-astra", "gpt-6.2-sol", "claude-opus-5-5"]) {
        const policy = decodeDispatchPolicy(rawWithAstra63({ [slug]: { allowPersistent } }));
        assert.isDefined(policy, `${slug} allowPersistent ${JSON.stringify(allowPersistent)}`);
        assert.strictEqual(policy?.models.size, 7);
        assert.deepStrictEqual(policy?.models.get("gpt-6.2-sol")?.allowedEfforts, ["ultra"]);
        assert.deepStrictEqual(policy?.models.get("gpt-6.2-astra")?.allowedEfforts, [
          "high",
          "ultra",
        ]);
      }
    }
    // Persistent written straight into allowedEfforts still invalidates the file, as on the old server.
    assert.strictEqual(
      decodeDispatchPolicy(
        rawWithAstra63({ [ASTRA_63]: { allowedEfforts: ["high", "ultra", "persistent"] } }),
      ),
      undefined,
    );
  });

  it.effect("the reader turns Persistent on and off with the 6.3 opt-in in the file", () => {
    const warnings: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn")
        warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
    });
    const persistent = (policy: DispatchPolicy | undefined) =>
      decideDispatch(
        codexTarget(ASTRA_63, {
          policy,
          options: [effort("persistent")],
          explicitOptionIds: explicitEffort,
        }),
      ).kind;
    const persistentRun = (policy: DispatchPolicy | undefined) =>
      checkDelegatedRun({ ...run(ASTRA_63, [effort("persistent")], undefined), policy });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-dispatch-policy-",
      });
      const policyPath = path.join(directory, "orchestration-policy.json");
      const writePolicy = makePolicyWriter(policyPath);
      const withAstra63 = (edits: Record<string, Record<string, unknown>> = {}) =>
        writePolicy((raw) => {
          const next = rawWithAstra63(edits);
          raw.models = next.models;
        });

      yield* Effect.gen(function* () {
        const reader = yield* DispatchPolicyReader;

        yield* withAstra63({ [ASTRA_63]: { allowPersistent: true } });
        const on = yield* readLoaded(reader);
        assert.strictEqual(on?.models.size, 7);
        assert.strictEqual(persistent(on), "accept");
        assert.strictEqual(persistentRun(on), undefined);

        yield* withAstra63();
        const off = yield* readLoaded(reader);
        assert.strictEqual(off?.models.size, 7);
        assert.strictEqual(persistent(off), "refuse");
        assert.isString(persistentRun(off));

        yield* withAstra63({ [ASTRA_63]: { allowPersistent: "yes" } });
        const malformed = yield* readLoaded(reader);
        assert.strictEqual(malformed?.models.size, 7);
        assert.strictEqual(persistent(malformed), "refuse");
        assert.isString(persistentRun(malformed));

        yield* withAstra63({ "gpt-6.2-sol": { allowPersistent: true } });
        const onSol = yield* readLoaded(reader);
        assert.strictEqual(onSol?.models.get("gpt-6.2-sol")?.lockedEffort, "ultra");
        assert.strictEqual(persistent(onSol), "refuse");

        assert.deepStrictEqual(warnings, []);
      }).pipe(Effect.provide(layerPolicyFile(policyPath)));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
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
      if (logLevel === "Info" && text.startsWith("Dispatch policy")) infos.push(text);
    });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-dispatch-policy-",
      });
      const policyPath = path.join(directory, "orchestration-policy.json");
      const writePolicy = makePolicyWriter(policyPath);

      const def = yield* resolveDispatchPolicy(yield* DispatchPolicyReader).pipe(Effect.flip);
      assert.include(def, "fail-closed");
      const optEff = Effect.flatMap(DispatchPolicyReader, resolveDispatchPolicy);
      assert.isUndefined(yield* Effect.provide(optEff, layerUncheckedForTest));

      yield* Effect.gen(function* () {
        const reader = yield* DispatchPolicyReader;

        assert.isUndefined(yield* resolveDispatchPolicy(reader));

        yield* writePolicy();
        const live = yield* readLoaded(reader);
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
        const edited = yield* readLoaded(reader);
        assert.strictEqual(edited?.models.get("claude-opus-5-5")?.defaultEffort, "xhigh");
        const opus = decideDispatch(claudeTarget("claude-opus-5-5", { policy: edited }));
        assert.deepStrictEqual(opus.kind === "accept" ? opus.options : undefined, [
          { id: "effort", value: "xhigh" },
        ]);
        assert.strictEqual(infos.length, 2);

        yield* writePolicy((raw) => {
          editRow(raw, "claude-opus-5-5", { effortOption: "efort" });
        });
        assert.strictEqual((yield* reader.read).kind, "Invalid");
        assert.include(yield* resolveDispatchPolicy(reader).pipe(Effect.flip), "fail-closed");
        assert.strictEqual(warnings.length, 1);
        assert.strictEqual((yield* reader.read).kind, "Invalid");
        assert.strictEqual(warnings.length, 1);
        const upstream = decideDispatch(claudeTarget("claude-opus-5-5", { policy: undefined }));
        assert.deepStrictEqual(
          upstream.kind === "accept" ? upstream.dispatch.effortSource : upstream.kind,
          "provider-default",
        );

        yield* writePolicy((raw) => {
          editRow(raw, "gpt-6.2-astra", { allowedEfforts: ["high", "ultra", "high"] });
        });
        assert.strictEqual((yield* reader.read).kind, "Invalid");
        assert.strictEqual(warnings.length, 2);

        yield* fileSystem.remove(policyPath);
        assert.strictEqual((yield* reader.read).kind, "MissingAfterConfigured");
        assert.strictEqual(warnings.length, 3);
        yield* reader.read;
        assert.strictEqual(warnings.length, 3);
      }).pipe(Effect.provide(layerPolicyFile(policyPath)));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("reads the file again after a failed read of an unchanged file", () => {
    const warnings: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn")
        warnings.push(Array.isArray(message) ? message.join(" ") : String(message));
    });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-dispatch-policy-",
      });
      const policyPath = path.join(directory, "orchestration-policy.json");
      yield* makePolicyWriter(policyPath)();

      let failuresLeft = 3; // One for the startup read.
      const flakyFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        readFileString: (target, encoding) => {
          if (failuresLeft === 0) return fileSystem.readFileString(target, encoding);
          failuresLeft -= 1;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Busy",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: target,
              description: "The file is locked by another process.",
            }),
          );
        },
      });

      yield* Effect.gen(function* () {
        const reader = yield* DispatchPolicyReader;
        assert.strictEqual((yield* reader.read).kind, "Invalid");
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0] ?? "", "fail-closed");
        assert.strictEqual((yield* reader.read).kind, "Invalid");
        assert.strictEqual(warnings.length, 1);
        const policy = yield* reader.read;
        assert.strictEqual(policy.kind === "Loaded" ? policy.policy.models.size : 0, 6);
        assert.strictEqual(yield* reader.read, policy);
        assert.strictEqual(warnings.length, 1);
      }).pipe(
        Effect.provide(
          layerFromPath(policyPath).pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, flakyFileSystem)),
            Layer.provide(SqlitePersistence.layerMemory),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("latches a policy file it has seen, so losing it fails closed until a reset", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-policy-latch-" });
      const policyPath = `${directory}/orchestration-policy.json`;
      const filename = `${directory}/statev2.sqlite`;
      const writePolicy = makePolicyWriter(policyPath);
      const busy = { _tag: "Busy", module: "FileSystem", method: "readFile" } as const;
      let readFails = true;
      const layerFlakyRead = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (target) =>
          readFails
            ? Effect.fail(PlatformError.systemError(busy))
            : fileSystem.readFileString(target),
      });
      const serverRun = <E, R>(use: (kind: Effect.Effect<string>) => Effect.Effect<void, E, R>) =>
        Effect.flatMap(DispatchPolicyReader, (reader) =>
          use(Effect.map(reader.read, ({ kind }) => kind)),
        ).pipe(
          Effect.provide(
            Layer.provide(layerFromPath(policyPath), [
              layerFlakyRead,
              SqlitePersistence.layerFromPath(filename),
            ]),
          ),
        );
      // The delete `t3 dispatch-policy reset` runs, from a connection of its own.
      const reset = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`DELETE FROM jeongu_dispatch_policy_state`,
      ).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

      /** Corrupts the file but keeps its size and time, as a coarse clock can. */
      const corrupt = Effect.gen(function* () {
        const { size, mtime } = yield* fileSystem.stat(policyPath);
        const time = Option.getOrThrow(mtime);
        yield* fileSystem.writeFileString(policyPath, "x".repeat(Number(size)));
        yield* fileSystem.utimes(policyPath, time, time);
      });

      yield* serverRun(
        Effect.fnUntraced(function* (kind) {
          assert.strictEqual(yield* kind, "Invalid");
          readFails = false;
          assert.strictEqual(yield* kind, "Unconfigured");
        }),
      );
      yield* writePolicy();
      // Startup alone latches: nothing reads the policy during this run.
      yield* serverRun(() => Effect.void);
      yield* fileSystem.remove(policyPath);
      yield* serverRun(
        Effect.fnUntraced(function* (kind) {
          assert.strictEqual(yield* kind, "MissingAfterConfigured");
          yield* reset;
          assert.strictEqual(yield* kind, "Unconfigured");
          yield* writePolicy();
          assert.strictEqual(yield* kind, "Loaded");
          yield* corrupt;
          assert.strictEqual(yield* kind, "Invalid");
          yield* writePolicy();
          assert.strictEqual(yield* kind, "Loaded");
          yield* reset; // No read sees this one.
          yield* corrupt;
          assert.strictEqual(yield* kind, "Invalid");
          yield* fileSystem.remove(policyPath);
          assert.strictEqual(yield* kind, "MissingAfterConfigured");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed while the latch cannot be confirmed, and never forgets a file it saw",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-policy-latch-" });
        const policyPath = `${directory}/orchestration-policy.json`;
        yield* Effect.gen(function* () {
          const reader = yield* DispatchPolicyReader;
          const kind = Effect.map(reader.read, (state) => state.kind);
          assert.strictEqual(yield* sql.withTransaction(kind), "Unconfirmed");
          assert.strictEqual(yield* kind, "Unconfigured");

          const writePolicy = makePolicyWriter(policyPath);
          yield* writePolicy();
          yield* sql`PRAGMA query_only = ON`;
          assert.strictEqual(yield* kind, "Unconfirmed");
          yield* fileSystem.remove(policyPath);
          assert.strictEqual(yield* kind, "Unconfirmed");
          yield* sql`PRAGMA query_only = OFF`;
          assert.strictEqual(yield* kind, "MissingAfterConfigured");
          yield* sql`DELETE FROM jeongu_dispatch_policy_state`;
          assert.strictEqual(yield* kind, "Unconfigured");

          yield* writePolicy();
          assert.strictEqual(yield* sql.withTransaction(kind), "Unconfirmed");
          yield* fileSystem.remove(policyPath);
          assert.strictEqual(yield* kind, "MissingAfterConfigured");
          yield* writePolicy();
          assert.strictEqual(yield* kind, "Loaded");
          yield* sql`DROP TABLE jeongu_dispatch_policy_state`;
          assert.strictEqual(yield* kind, "Unconfirmed");
        }).pipe(Effect.provide(layerFromPath(policyPath)));
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(SqlitePersistence.layerMemory, NodeServices.layer)),
      ),
  );

  it("classifies live quota pool states", () => {
    const p = { instanceId: "c", driver: "codex", checkedAt: "2026-06-17T00:00:00Z", auth: {} };
    const mk = (u?: number) => {
      const windows =
        u === undefined ? [] : [{ id: "w", kind: "weekly", label: "W", usedPercent: u }];
      return (
        u === undefined ? p : { ...p, usageLimits: { checkedAt: p.checkedAt, windows } }
      ) as never;
    };
    const got = [20, 85, 97, 100, undefined].map((u) => classifyProviderQuota(mk(u), [], 0));
    assert.deepStrictEqual(got, ["full", "tight", "low", "out", "unknown"]);
  });

  it("decideDispatch uses modelSelection.options wording on t3_thread_launch while preserving delegate_task", () => {
    const solMediumLaunch = decideDispatch(
      codexTarget("gpt-6.2-sol", {
        surface: "t3_thread_launch",
        options: [effort("medium")],
        explicitOptionIds: explicitEffort,
        genuineInheritance: false,
      }),
    );
    assert.deepStrictEqual(solMediumLaunch, {
      kind: "refuse",
      message:
        'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass modelSelection.options with { id: "reasoningEffort", value: "ultra" }.',
    });

    const solInheritedLaunch = decideDispatch(
      codexTarget("gpt-6.2-sol", {
        surface: "t3_thread_launch",
        options: [effort("medium")],
        genuineInheritance: true,
      }),
    );
    assert.deepStrictEqual(solInheritedLaunch, {
      kind: "refuse",
      message:
        'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass modelSelection.options with { id: "reasoningEffort", value: "ultra" }.',
    });

    const astraOmittedLaunch = decideDispatch(
      codexTarget("gpt-6.2-astra", {
        surface: "t3_thread_launch",
        genuineInheritance: false,
      }),
    );
    assert.deepStrictEqual(astraOmittedLaunch, {
      kind: "refuse",
      message:
        'gpt-6.2-astra needs an explicit reasoningEffort in modelSelection.options: one of "high", "ultra".',
    });

    const astraCarriedLaunch = decideDispatch(
      codexTarget("gpt-6.2-astra", {
        surface: "t3_thread_launch",
        options: [effort("high")],
        genuineInheritance: false,
      }),
    );
    assert.deepStrictEqual(astraCarriedLaunch, {
      kind: "refuse",
      message:
        'gpt-6.2-astra needs an explicit reasoningEffort in modelSelection.options: one of "high", "ultra".',
    });

    const solMediumDelegate = decideDispatch(
      codexTarget("gpt-6.2-sol", {
        surface: "delegate_task",
        options: [effort("medium")],
        explicitOptionIds: explicitEffort,
      }),
    );
    assert.deepStrictEqual(solMediumDelegate, {
      kind: "refuse",
      message:
        'gpt-6.2-sol runs only at reasoningEffort "ultra". Pass target.options.reasoningEffort: "ultra".',
    });

    const astraOmittedDelegate = decideDispatch(
      codexTarget("gpt-6.2-astra", {
        surface: "delegate_task",
      }),
    );
    assert.deepStrictEqual(astraOmittedDelegate, {
      kind: "refuse",
      message:
        'gpt-6.2-astra needs an explicit target.options.reasoningEffort: one of "high", "ultra".',
    });
  });

  it("decideDispatch fills gemini-4-neon defaultEffort high, keeps explicit thought_level, and preserves non-effort options", () => {
    const raw = rawLivePolicy();
    editRow(raw, "gemini-4-neon", {
      providerDriver: "antigravity",
      effortOption: "thought_level",
      defaultEffort: "high",
      allowedEfforts: ["medium", "high", "xhigh"],
      tier: "1-3",
    });
    const policy = decodeOrThrow(raw);
    const geminiTarget = (overrides: Partial<DecideInput> = {}): DecideInput => ({
      policy,
      surface: "t3_thread_launch",
      driver: "antigravity",
      instanceId: "antigravity_jk10",
      model: "gemini-4-neon",
      canonicalModel: "gemini-4-neon",
      options: undefined,
      explicitOptionIds: new Set(),
      genuineInheritance: false,
      reasoningOptionId: "thought_level",
      canFill: () => true,
      ...overrides,
    });

    const filled = decideDispatch(
      geminiTarget({
        options: [{ id: "grounding", value: true }],
        explicitOptionIds: new Set(["grounding"]),
      }),
    );
    assert.deepStrictEqual(filled, {
      kind: "accept",
      options: [
        { id: "grounding", value: true },
        { id: "thought_level", value: "high" },
      ],
      dispatch: {
        model: "gemini-4-neon",
        effort: { id: "thought_level", value: "high" },
        effortSource: "policy-default",
      },
    });

    const explicitMedium = decideDispatch(
      geminiTarget({
        options: [
          { id: "grounding", value: true },
          { id: "thought_level", value: "medium" },
        ],
        explicitOptionIds: new Set(["grounding", "thought_level"]),
      }),
    );
    assert.deepStrictEqual(explicitMedium, {
      kind: "accept",
      options: [
        { id: "grounding", value: true },
        { id: "thought_level", value: "medium" },
      ],
      dispatch: {
        model: "gemini-4-neon",
        effort: { id: "thought_level", value: "medium" },
        effortSource: "explicit",
      },
    });
  });

  it("reconcileRemoteDispatch reconciles matching, legacy ultracode, receiver-only fills, and rejects mismatches", () => {
    const policy = livePolicy();

    // 1. Matching effort is kept unchanged.
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy,
        driver: "codex",
        canonicalModel: "gpt-6.2-sol",
        launchedModel: "gpt-6.2-sol",
        dispatch: {
          model: "gpt-6.2-sol",
          effort: { id: "reasoningEffort", value: "ultra" },
          effortSource: "policy-default",
        },
        launchedOptions: [{ id: "reasoningEffort", value: "ultra" }],
      }),
      {
        kind: "ok",
        dispatch: {
          model: "gpt-6.2-sol",
          effort: { id: "reasoningEffort", value: "ultra" },
          effortSource: "policy-default",
        },
      },
    );

    // 2. Matching absent effort stays provider-default.
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy: undefined,
        driver: undefined,
        canonicalModel: "gpt-5.4",
        launchedModel: "gpt-5.4",
        dispatch: {
          model: "gpt-5.4",
          effort: null,
          effortSource: "provider-default",
        },
        launchedOptions: undefined,
      }),
      {
        kind: "ok",
        dispatch: {
          model: "gpt-5.4",
          effort: null,
          effortSource: "provider-default",
        },
      },
    );

    // 3. Legacy Claude ultracode -> xhigh + ultracode: true preserves explicit provenance (no sender policy).
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy: undefined,
        driver: undefined,
        canonicalModel: "claude-opus-5-5",
        launchedModel: "claude-opus-5-5",
        dispatch: {
          model: "claude-opus-5-5",
          effort: { id: "effort", value: "ultracode" },
          effortSource: "explicit",
        },
        launchedOptions: [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      }),
      {
        kind: "ok",
        dispatch: {
          model: "claude-opus-5-5",
          effort: { id: "effort", value: "xhigh" },
          effortSource: "explicit",
        },
      },
    );

    // 3b. Legacy Claude ultracode also reconciles when sender policy permits xhigh.
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy,
        driver: "claudeAgent",
        canonicalModel: "claude-opus-5-5",
        launchedModel: "claude-opus-5-5",
        dispatch: {
          model: "claude-opus-5-5",
          effort: { id: "effort", value: "ultracode" },
          effortSource: "explicit",
        },
        launchedOptions: [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      }),
      {
        kind: "ok",
        dispatch: {
          model: "claude-opus-5-5",
          effort: { id: "effort", value: "xhigh" },
          effortSource: "explicit",
        },
      },
    );

    // 3c. Explicit ultracode: false falls outside legacy equivalence and is rejected.
    const ultracodeFalse = reconcileRemoteDispatch({
      policy: undefined,
      driver: undefined,
      canonicalModel: "claude-opus-5-5",
      launchedModel: "claude-opus-5-5",
      dispatch: {
        model: "claude-opus-5-5",
        effort: { id: "effort", value: "ultracode" },
        effortSource: "explicit",
      },
      launchedOptions: [
        { id: "effort", value: "xhigh" },
        { id: "ultracode", value: false },
      ],
    });
    assert.strictEqual(ultracodeFalse.kind, "mismatch");

    // 3d. Legacy Claude ultracode is rejected when sender policy forbids xhigh.
    const lockedHighRaw = rawLivePolicy();
    editRow(lockedHighRaw, "claude-opus-5-5", {
      defaultEffort: "high",
      lockedEffort: "high",
      allowedEfforts: ["high"],
    });
    const ultracodeForbidden = reconcileRemoteDispatch({
      policy: decodeOrThrow(lockedHighRaw),
      driver: "claudeAgent",
      canonicalModel: "claude-opus-5-5",
      launchedModel: "claude-opus-5-5",
      dispatch: {
        model: "claude-opus-5-5",
        effort: { id: "effort", value: "ultracode" },
        effortSource: "explicit",
      },
      launchedOptions: [
        { id: "effort", value: "xhigh" },
        { id: "ultracode", value: true },
      ],
    });
    assert.strictEqual(ultracodeForbidden.kind, "mismatch");

    // 4. Receiver-only fill promoted to policy-default when sender has no policy.
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy: undefined,
        driver: undefined,
        canonicalModel: "gpt-6.2-sol",
        launchedModel: "gpt-6.2-sol",
        dispatch: {
          model: "gpt-6.2-sol",
          effort: null,
          effortSource: "provider-default",
        },
        launchedOptions: [{ id: "reasoningEffort", value: "ultra" }],
      }),
      {
        kind: "ok",
        dispatch: {
          model: "gpt-6.2-sol",
          effort: { id: "reasoningEffort", value: "ultra" },
          effortSource: "policy-default",
        },
      },
    );

    // 4b. Receiver-only fill permitted by sender policy is promoted to policy-default.
    assert.deepStrictEqual(
      reconcileRemoteDispatch({
        policy,
        driver: "claudeAgent",
        canonicalModel: "claude-opus-5-5",
        launchedModel: "claude-opus-5-5",
        dispatch: {
          model: "claude-opus-5-5",
          effort: null,
          effortSource: "provider-default",
        },
        launchedOptions: [{ id: "effort", value: "medium" }],
      }),
      {
        kind: "ok",
        dispatch: {
          model: "claude-opus-5-5",
          effort: { id: "effort", value: "medium" },
          effortSource: "policy-default",
        },
      },
    );

    // 4c. Receiver-only fill forbidden by sender policy is rejected.
    const forbiddenFill = reconcileRemoteDispatch({
      policy,
      driver: "claudeAgent",
      canonicalModel: "claude-opus-5-5",
      launchedModel: "claude-opus-5-5",
      dispatch: {
        model: "claude-opus-5-5",
        effort: null,
        effortSource: "provider-default",
      },
      launchedOptions: [{ id: "effort", value: "low" }],
    });
    assert.strictEqual(forbiddenFill.kind, "mismatch");

    // 5. Incompatible post-launch effort change is rejected.
    const changed = reconcileRemoteDispatch({
      policy,
      driver: "codex",
      canonicalModel: "gpt-6.2-astra",
      launchedModel: "gpt-6.2-astra",
      dispatch: {
        model: "gpt-6.2-astra",
        effort: { id: "reasoningEffort", value: "high" },
        effortSource: "explicit",
      },
      launchedOptions: [{ id: "reasoningEffort", value: "low" }],
    });
    assert.strictEqual(changed.kind, "mismatch");

    // 5b. Dropped sender effort is rejected.
    const dropped = reconcileRemoteDispatch({
      policy: undefined,
      driver: undefined,
      canonicalModel: "gpt-6.2-astra",
      launchedModel: "gpt-6.2-astra",
      dispatch: {
        model: "gpt-6.2-astra",
        effort: { id: "reasoningEffort", value: "high" },
        effortSource: "explicit",
      },
      launchedOptions: [],
    });
    assert.strictEqual(dropped.kind, "mismatch");

    // Matching effort must not mask a different model chosen by the peer.
    const restricted = reconcileRemoteDispatch({
      policy: { ...policy, manualOnlyModels: new Set(["gemini-3.8-flash"]) },
      driver: "antigravity",
      canonicalModel: "gemini-4-neon",
      dispatch: { model: "gemini-4-neon", effort: null, effortSource: "provider-default" },
      launchedModel: "gemini-3.8-flash-high",
      launchedOptions: undefined,
    });
    assert.strictEqual(restricted.kind, "mismatch");
  });

  it("decodes optional tiers from orchestration-policy.json while keeping omission valid", () => {
    const withTiers = livePolicy();
    assert.strictEqual(withTiers.tiers?.size, 4);
    assert.deepStrictEqual(withTiers.tiers?.get(1)?.models.get("codex"), {
      model: "gpt-6.2-astra",
      effort: "ultra",
    });
    assert.deepStrictEqual(withTiers.tiers?.get(3)?.models.get("gemini"), {
      model: "gemini-4-neon",
      effort: "medium",
      fallbackModel: "gemini-4-carbon",
    });
    assert.deepStrictEqual(withTiers.tiers?.get(4)?.models.get("routineClaude"), {
      model: "claude-sonnet-5-5",
      effort: "medium",
    });

    const withoutTiersRaw = { ...rawLivePolicy() } as Record<string, unknown>;
    delete withoutTiersRaw.tiers;
    const withoutTiers = decodeDispatchPolicy(withoutTiersRaw);
    assert.isDefined(withoutTiers);
    assert.isUndefined(withoutTiers?.tiers);

    assert.isUndefined(
      decodeDispatchPolicy({
        ...withoutTiersRaw,
        tiers: {
          a: { tier: 1, models: { codex: { model: "gpt-6.2-astra", effort: "ultra" } } },
          b: { tier: 1, models: { claude: { model: "claude-opus-5-5", effort: "high" } } },
        },
      }),
    );
    assert.isUndefined(
      decodeDispatchPolicy({
        ...withoutTiersRaw,
        tiers: {
          bad: { tier: 1, models: { codex: { model: "gpt-6.2-astra", effort: "invalid" } } },
        },
      }),
    );
  });

  it("a missing or malformed tier description never makes a valid policy file invalid", () => {
    for (const description of [undefined, null, 7, "", "two\nlines", "a | b"]) {
      const raw = rawTieredPolicy();
      raw.tiers["heavy-audit-creative"]!.description = description;
      const tier = decodeDispatchPolicy(raw)?.tiers?.get(1);
      assert.strictEqual(tier?.models.size, 3, JSON.stringify(description));
      assert.strictEqual(tier?.description, description);
    }
  });

  it("enforces prohibitedModels and manualOnlyModels across suffixes, filtered catalogs, and exact locks", () => {
    const raw = {
      ...rawLivePolicy(),
      prohibitedModels: ["claude-fable-5-2", "gemini-3.8-flash"],
      manualOnlyModels: ["gemini-4-hydrogen", "Orchestrator (Neon)", "claude-opus-4-6"],
    };
    const { models } = raw;
    delete models["claude-fable-5-2"];
    models["gemini-3.8-flash-low"] = {
      providerDriver: "antigravity",
      effortOption: "thought_level",
      defaultEffort: "high",
      lockedEffort: "high",
      allowedEfforts: ["high"],
    };
    const policy = decodeDispatchPolicy(raw);
    assert.isDefined(policy);
    assert.isUndefined(decodeDispatchPolicy({ ...raw, prohibitedModels: [""] }));
    assert.isUndefined(decodeDispatchPolicy({ ...raw, manualOnlyModels: ["  "] }));
    const opusOnly = [{ slug: "claude-opus-5-5", aliases: ["opus"] }];
    const bedrock = "US.Anthropic.Claude-Fable-5-2-20260401-V1:0[1M]";
    const custom1m = [{ slug: "claude-fable-5-2[1m]" }, ...opusOnly];
    const agy13 = [{ slug: "gemini-3.8-flash-high" }, { slug: "gemini-4-hydrogen-high" }];
    for (const [driver, ms, model, isNonDirectRun, expected] of [
      ["claudeAgent", custom1m, "claude-fable-5-2[1m]", false, "prohibited"],
      ["claudeAgent", opusOnly, "claude-fable-5-2-20260401", false, "prohibited"],
      ["claudeAgent", opusOnly, bedrock, false, "prohibited"],
      ["claudeAgent", opusOnly, "opus-4.6@20260401[1m]", true, "manual-only"],
      ["claudeAgent", opusOnly, "fable", false, "prohibited"],
      ["claudeAgent", opusOnly, "fable[1m]", false, "prohibited"],
      ["antigravity", agy13, "gemini-3.8-flash-high", false, "prohibited"],
      ["antigravity", agy13, "gemini-4-hydrogen-high", true, "manual-only"],
      ["antigravity", agy13, "GEMINI-3.8-FLASH-HIGH-MAX", false, "prohibited"],
      ["antigravity", agy13, ANTIGRAVITY_DEFAULT_MODEL, false, "cannot be verified"],
    ] as const) {
      const { canonicalModel } = policyModel(policy, { driver, models: ms }, model);
      const args = { policy, driver, models: ms, model, canonicalModel, isNonDirectRun };
      assert.include(checkTurnStartModelPolicy(args) ?? "", expected, model);
    }
    const agyCat = { driver: "antigravity", models: [{ slug: "gemini-3.8-flash" }] };
    const r = policyModel(policy, agyCat, "gemini-3.8-flash-low");
    assert.strictEqual(r.canonicalModel, "gemini-3.8-flash-low");
    assert.strictEqual(r.row?.lockedEffort, "high");
    const opts = { policy, surface: "t3_thread_launch" as const, genuineInheritance: true };
    for (const id of [
      "claude-fable-5-2",
      "us.anthropic.claude-fable-5-2-v1",
      "us.anthropic.claude-opus-4-6-v1",
    ]) {
      assert.strictEqual(decideDispatch(claudeTarget(id, { policy })).kind, "refuse", id);
    }
    assert.strictEqual(decideDispatch(claudeTarget("gemini-4-hydrogen", opts)).kind, "refuse");
    const allowed = claudeTarget("us.anthropic.claude-sonnet-5-5-v1:0[1m]", { policy });
    assert.strictEqual(decideDispatch(allowed).kind, "accept");
  });
});
