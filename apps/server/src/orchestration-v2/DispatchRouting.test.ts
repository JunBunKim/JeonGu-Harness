import { assert, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts/server";

import { decodeDispatchPolicy } from "./DispatchPolicy.ts";
import { computeAccountRouting, computeReviewRouting } from "./DispatchRouting.ts";

const weekly = (usedPercent: number, day = 23, id = "weekly") => {
  return { id, kind: "weekly", usedPercent, resetsAt: `2026-06-${day}T00:00:00Z` };
};
/** Lists the default model last, so a route must read `isDefault`. */
const account = (id: string, driver: string, slugs: string[], ...windows: object[]) => {
  const models = slugs.map((slug, i) => ({ slug, isDefault: i === slugs.length - 1 }));
  return { instanceId: id, driver, models, auth: {}, usageLimits: { windows } } as never;
};
const base = {
  sources: [],
  now: Date.parse("2026-06-17T00:00:00Z"),
  canDispatch: ({ instanceId }: ServerProvider) => instanceId !== "disabled",
};
const accountRoutes = (...providers: ServerProvider[]) =>
  computeAccountRouting({ ...base, providers }).map(
    ({ driver, bucket, accounts }) =>
      `${driver}/${bucket}: ${accounts.map((route) => route.providerInstanceId).join(" ")}`,
  );

it("spends the soonest-expiring usable quota first and hides drivers with one account", () => {
  const codex = (id: string, ...windows: object[]) => account(id, "codex", ["gpt-a"], ...windows);
  const routes = accountRoutes(
    codex("tight", weekly(85, 18)),
    codex("late", weekly(10)),
    codex("soon", weekly(60, 19)),
    codex("soon-more-left", weekly(20, 19)),
    codex("out", weekly(100, 18)),
    codex("unknown"),
    codex("disabled", weekly(0, 18)),
    account("only-claude", "claudeAgent", ["claude-a"], weekly(10)),
  );
  assert.deepStrictEqual(routes, ["codex/null: soon-more-left soon late tight"]);
});

it("ranks separately metered allowances apart", () => {
  const ag = (id: string, ...windows: object[]) =>
    account(id, "antigravity", ["gemini-a", "claude-a"], ...windows);
  const claude = (id: string, ...windows: object[]) =>
    account(id, "claudeAgent", ["claude-fable-a", "claude-a"], ...windows);
  const routes = accountRoutes(
    ag("a", weekly(1, 19, "gemini-w"), weekly(1, 21, "3p-w")),
    ag("b", weekly(1, 21, "gemini-w"), weekly(1, 19, "3p-w")),
    claude("c", weekly(1, 19, "seven_day"), weekly(100, 23, "seven_day_fable")),
    claude("d", weekly(1, 21, "seven_day")),
  );
  assert.deepStrictEqual(routes.toSorted(), [
    "antigravity/3p: b a",
    "antigravity/gemini: a b",
    "claudeAgent/fable: d",
    "claudeAgent/null: c d",
  ]);
});

const cl = (used: number) => account("cl", "claudeAgent", ["claude"], weekly(used));
const cx = (used: number) => account("cx", "codex", ["gpt-a"], weekly(used));
const ag = (used: number, model = "gemini") =>
  account("ag", "antigravity", [model], weekly(used, 23, "gemini-w"));
// An Antigravity account can default to Claude, which is no second family for a Claude author.
const mixed = account("ag", "antigravity", ["gemini", "claude"], weekly(0, 23, "3p-w"));
const thread = { instanceId: "ag", model: "claude" } as never;

const policyOf = (policy: object) =>
  decodeDispatchPolicy({ crossProviderOmittedModel: "refuse", models: {}, ...policy });
const claude = { model: "claude", effort: "max" };
const gpt = { model: "gpt-a", effort: "high" };
const gemini = { model: "gemini", effort: "low", fallbackModel: "gemini-b" };
const heavy = { claude, gpt, gemini: { ...gemini, fallbackEffort: "high" } };
const tiers = policyOf({
  tiers: { heavy: { tier: 1, models: heavy }, light: { tier: 3, models: { gpt, gemini } } },
});
const prohibited = policyOf({ prohibitedModels: ["gpt-a"] });
const manualOnly = policyOf({ manualOnlyModels: ["gpt-a"] });

type Review = Parameters<typeof computeReviewRouting>[0];
it.each<readonly [string, Review["author"], Review["policy"], ServerProvider[], string]>([
  ["no policy", "claude", undefined, [mixed, cx(40)], "null cx gpt-a null"],
  ["Claude on Antigravity", "codex", undefined, [mixed, cx(0)], "null ag claude null"],
  ["the author's thread", thread, undefined, [mixed, cx(40)], "null cx gpt-a null"],
  ["nobody left", "claude", undefined, [mixed, cx(100)], ""],
  ["prohibited", "claude", prohibited, [cx(0), ag(50)], "null ag gemini null"],
  ["manual-only", "claude", manualOnly, [cx(0), ag(50)], "null ag gemini null"],
  ["most left", "claude", tiers, [cx(50), ag(10)], "1 ag gemini low, 3 ag gemini low"],
  ["fallback", "claude", tiers, [ag(10, "gemini-b")], "1 ag gemini-b high, 3 ag gemini-b null"],
  ["9% is short", "codex", tiers, [cl(50), ag(91)], "1 cl claude max, 3 cl claude max stand-in"],
  ["10% is not", "codex", tiers, [cl(85), ag(90)], "1 cl claude max, 3 ag gemini low"],
  ["all short", "codex", tiers, [cl(97), ag(93)], "1 ag gemini low short, 3 ag gemini low short"],
])("review routing: %s", (_name, author, policy, providers, expected) => {
  const routes = computeReviewRouting({ ...base, author, policy, providers }).map((route) => {
    const flags = `${route.standIn ? " stand-in" : ""}${route.short ? " short" : ""}`;
    return `${route.tier} ${route.providerInstanceId} ${route.model} ${route.effort}${flags}`;
  });
  assert.strictEqual(routes.join(", "), expected);
});
