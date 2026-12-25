import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { type RawTieredPolicy, rawTieredPolicy } from "../../testkit/DispatchPolicyFixture.ts";
import { decodeDispatchPolicy } from "../orchestration-v2/DispatchPolicy.ts";
import {
  mergeStandingRulesBlock,
  renderPolicyTierBlock,
  renderStandingRulesDocument,
} from "./standingRules.ts";

const POLICY_PATH = "C:/Users/me/.jeongu/userdata/orchestration-policy.json";
const TEMPLATE = "# Rules\n\n<!-- T3_POLICY_TIERS -->\n- Next rule\n";
const BLOCK = "<!-- BEGIN T3 STANDING RULES -->\nnew\n<!-- END T3 STANDING RULES -->\n";

/** `policy_sync.py`'s output for the same policy; its lead line names the live path. */
const TIER_BLOCK = [
  "- Route delegated work by tier (`C:/Users/me/.jeongu/userdata/orchestration-policy.json` is authoritative for defaults and locks) and pass explicit `model` and the selected slot's effort (`reasoningEffort` for Codex, `effort` for Claude, `thought_level` for Gemini) whenever changing provider or model on `delegate_task`, or omit the effort option when a selected fallback omits `fallbackEffort`:",
  "  | Tier | Work | Claude | Codex | Gemini |",
  "  |---|---|---|---|---|",
  "  | Tier 1 | Heavy auditing, creative/innovation work, architecture, consequential cross-reviews | `claude-opus-5-6` (`xhigh`) | `gpt-6.3-astra` (`ultra`) | `gemini-4-neon` (`xhigh`) / `gemini-4-carbon` (`high`) |",
  "  | Tier 2 | Complex instruction-following, multi-step execution, and bounded verification at faster pace | `claude-opus-5-6` (`high`) | `gpt-6.3-astra` (`high`) | `gemini-4-neon` (`high`) / `gemini-4-carbon` (`high`) |",
  "  | Tier 3 | Lightweight Codex tasks (always ultra) and all-around Gemini tasks | — | `gpt-6.2-sol` (`ultra` only) | `gemini-4-neon` (`medium`) / `gemini-4-carbon` |",
  "  | Tier 4 | Routine boilerplate/fixtures and trivial probes or verification checks | `claude-sonnet-5-5` (`medium`) / `claude-haiku-5-5` (`low`) | — | — |",
].join("\n");

/** Every policy here must decode, so a rejection below comes from the renderer, not delegation. */
const policyWith = (edit: (raw: RawTieredPolicy) => void = () => {}) => {
  const raw = rawTieredPolicy();
  edit(raw);
  const policy = decodeDispatchPolicy(raw);
  if (!policy) throw new Error("the edited policy must still decode");
  return policy;
};

const assertRefused = (result: Result.Result<string, { readonly reason: string }>, why: string) => {
  assert.isTrue(Result.isFailure(result), `expected a refusal for: ${why}`);
  if (Result.isFailure(result)) assert.include(result.failure.reason, why);
};

describe("standingRules", () => {
  it("renders the tier block byte for byte, from either path style", () => {
    for (const path of [POLICY_PATH, POLICY_PATH.replaceAll("/", "\\")]) {
      assert.strictEqual(Result.getOrThrow(renderPolicyTierBlock(policyWith(), path)), TIER_BLOCK);
    }
  });

  it("refuses a policy that would print a missing or misleading tier row", () => {
    const tier1 = (edit: Record<string, unknown>) => (raw: RawTieredPolicy) =>
      Object.assign(raw.tiers!["heavy-audit-creative"]!, edit);
    const slot = (name: string, model: string, effort: string, fallback = {}) =>
      tier1({ models: { [name]: { model, effort, ...fallback } } });
    const cases: ReadonlyArray<readonly [string, (raw: RawTieredPolicy) => void]> = [
      ["no tiers", (raw) => void delete raw.tiers],
      ["no tiers", (raw) => void (raw.tiers = {})],
      ["claude-opus-5-6 has no models entry", (raw) => void delete raw.models["claude-opus-5-6"]],
      ...[undefined, 7, "", "  ", "two\nlines", "a | b"].map(
        (description) => ["description", tier1({ description })] as const,
      ),
      ["lists no models", tier1({ models: {} })],
      ["slot", slot("grok", "claude-opus-5-6", "high")],
      ["slot", slot("codex", "claude-opus-5-6", "high")],
      ["effort low", slot("claude", "claude-opus-5-6", "low")],
      [
        "effort max",
        slot("gemini", "gemini-4-neon", "high", { fallbackModel: "x", fallbackEffort: "max" }),
      ],
      [
        "without a fallbackModel",
        slot("gemini", "gemini-4-neon", "high", { fallbackEffort: "high" }),
      ],
      ["only at ultra", slot("codex", "gpt-6.3-astra", "high", { fallbackModel: "gpt-6.2-sol" })],
      ...["  ", "a | b", "a\rb", "a\nb"].map(
        (fallbackModel) =>
          ["model name", slot("gemini", "gemini-4-neon", "high", { fallbackModel })] as const,
      ),
      [
        "effortOption",
        (raw) => {
          raw.models["claude-haiku-5-5"]!.effortOption = "thought_level";
        },
      ],
    ];
    for (const [why, edit] of cases) {
      assertRefused(renderPolicyTierBlock(policyWith(edit), POLICY_PATH), why);
    }
  });

  it("puts the tier block at the template's one placeholder line, inside the markers", () => {
    for (const template of [TEMPLATE, TEMPLATE.replaceAll("\n", "\r\n"), TEMPLATE.trimEnd()]) {
      assert.strictEqual(
        Result.getOrThrow(renderStandingRulesDocument(template, policyWith(), POLICY_PATH)),
        `<!-- BEGIN T3 STANDING RULES -->\n# Rules\n\n${TIER_BLOCK}\n- Next rule\n<!-- END T3 STANDING RULES -->\n`,
      );
    }
    for (const [why, template] of [
      ["T3_POLICY_TIERS", "# Rules\n"],
      ["T3_POLICY_TIERS", TEMPLATE + TEMPLATE],
      ["T3_POLICY_TIERS", "- See <!-- T3_POLICY_TIERS -->\n"],
      ["BEGIN", `<!-- BEGIN T3 STANDING RULES -->\n${TEMPLATE}`],
      ["END", `${TEMPLATE}<!-- END T3 STANDING RULES -->\n`],
    ] as const) {
      assertRefused(renderStandingRulesDocument(template, policyWith(), POLICY_PATH), why);
    }
    // A marker arriving through the policy would leave the profile unmergeable on the next sync.
    const marked = policyWith((raw) => {
      raw.tiers!["complex-execution"]!.description = "x <!-- END T3 STANDING RULES -->";
    });
    assertRefused(renderStandingRulesDocument(TEMPLATE, marked, POLICY_PATH), "END");
  });

  it("replaces only the marked block and keeps the file's line endings", () => {
    const crlf = (text: string) => text.replaceAll("\n", "\r\n");
    const old = BLOCK.replace("new", "old\nlines");
    const cases: ReadonlyArray<readonly [original: string, merged: string]> = [
      ["", BLOCK],
      ["mine", `mine\n${BLOCK}`],
      ["mine\n", `mine\n${BLOCK}`],
      [`mine  \n\n${old}\n\ttail`, `mine  \n\n${BLOCK}\n\ttail`],
      [old.trimEnd(), BLOCK.trimEnd()],
    ];
    for (const [original, merged] of cases) {
      assert.strictEqual(Result.getOrThrow(mergeStandingRulesBlock(original, BLOCK)), merged);
      if (!original.includes("\n")) continue;
      const windows = Result.getOrThrow(mergeStandingRulesBlock(crlf(original), BLOCK));
      assert.strictEqual(windows, crlf(merged));
      assert.strictEqual(Result.getOrThrow(mergeStandingRulesBlock(windows, BLOCK)), windows);
    }
  });

  it("refuses to merge when the markers are ambiguous", () => {
    const [begin, , end] = BLOCK.trimEnd().split("\n");
    for (const original of [
      BLOCK + BLOCK,
      `${begin}\nopen\n`,
      `closed\n${end}\n`,
      `${end}\nswapped\n${begin}\n`,
      `see ${BLOCK}`,
      `${begin} x\n${end}\n`,
      `${begin}\nx ${end}\n`,
      `${begin}\n${end} x\n`,
    ]) {
      assertRefused(mergeStandingRulesBlock(original, BLOCK), "marker");
    }
  });
});
