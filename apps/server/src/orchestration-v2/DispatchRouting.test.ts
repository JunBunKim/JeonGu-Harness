import { assert, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts/server";

import { decodeDispatchPolicy } from "./DispatchPolicy.ts";
import { computeAccountRouting, computeReviewRouting } from "./DispatchRouting.ts";

const weekly = (usedPercent: number, day = 23, id = "weekly") => {
  return { id, kind: "weekly", usedPercent, resetsAt: `2026-06-${day}T00:00:00Z` };
};
/** Lists the default model last, so a route must read `isDefault`. */
const account = (id: string, driver: string, slugs: string[], ...windows: object[]) => {
  const models = slugs.map((slug, i) => {
    const isDefault = i === slugs.length - 1;
    return {
      slug,
      isDefault,
      aliases: [isDefault ? "antigravity-default" : slug.replace("claude-", "")],
    };
  });
  return { instanceId: id, driver, models, auth: {}, usageLimits: { windows } } as never;
};
const base = {
  sources: [],
  now: Date.parse("2026-06-17T00:00:00Z"),
  canDispatch: ({ instanceId }: ServerProvider) => instanceId !== "disabled",
};
const accountRoutes = (...providers: ServerProvider[]) => routesWith([], ...providers);
const routesWith = (sources: object[], ...providers: ServerProvider[]) =>
  computeAccountRouting({ ...base, sources: sources as never, providers }).map(
    ({ driver, bucket, accounts }) =>
      `${driver}/${bucket}: ${accounts.map((route) => route.providerInstanceId).join(" ")}`,
  );

it("spends the soonest-expiring usable quota first and hides drivers with one account", () => {
  const codex = (id: string, ...windows: object[]) => account(id, "codex", ["gpt-a"], ...windows);
  const routes = accountRoutes(
    codex("tight", weekly(85, 18)),
    codex("soon", weekly(60, 19)),
    codex("soon-more-left", weekly(18.4, 19)),
    codex("soon-most-left", weekly(18.1, 19)),
    codex("out", weekly(100, 18)),
    codex("unknown"),
    codex("disabled", weekly(0, 18)),
    account("no-catalog", "codex", [], weekly(10, 20)),
    account("only-claude", "claudeAgent", ["claude-a"], weekly(10)),
  );
  const order = "soon-most-left soon-more-left soon no-catalog tight";
  assert.deepStrictEqual(routes, [`codex/null: ${order}`]);
});

it("ranks separately metered allowances apart", () => {
  const ag = (id: string, ...windows: object[]) =>
    account(id, "antigravity", ["gemini-a", "claude-a"], ...windows);
  const claude = (id: string, ...windows: object[]) =>
    account(id, "claudeAgent", ["claude-fable-a", "claude-a"], ...windows);
  const routes = accountRoutes(
    ag("a", weekly(1, 19, "gemini-w"), weekly(1, 21, "3p-w")),
    ag("b", weekly(1, 21, "gemini-w"), weekly(1, 19, "3p-w")),
    account("no-catalog", "antigravity", [], weekly(1, 23, "gemini-w")),
    claude("c", weekly(1, 19, "seven_day"), weekly(100, 23, "seven_day_fable")),
    claude("d", weekly(1, 21, "seven_day")),
    account("no-catalog", "claudeAgent", [], weekly(1, 23, "seven_day")),
  );
  assert.deepStrictEqual(routes.toSorted(), [
    "antigravity/3p: b a",
    "antigravity/gemini: a b no-catalog",
    "claudeAgent/fable: d no-catalog",
    "claudeAgent/null: c d no-catalog",
  ]);
});

it("reads an account that lists no models through the models its hub or siblings name", () => {
  const [opus, sonnet] = ["claude-opus-5-6", "claude-sonnet-5-5"];
  const windows = [weekly(1, 19, "seven_day"), weekly(1, 19, "seven_day_opus")];
  const empty = (id: string) => account(id, "claudeAgent", [], ...windows);
  const origin = "https://hub.example";
  const hub = { ...(empty("hub") as ServerProvider), auth: { endpoint: origin } } as never;
  const serving = (model: string, usedPercent: number) => {
    const usageLimits = { windows: [weekly(usedPercent, 23, "seven_day")] };
    return { id: model, driver: "claudeAgent", models: [model], usageLimits };
  };
  // Opus is spent on the hub, and its healthy Sonnet account cannot serve it.
  const source = { origin, accounts: [serving(opus, 100), serving(sonnet, 4)] };
  const direct = account("direct", "claudeAgent", [opus, sonnet], ...windows);
  const listed = routesWith([source], hub, direct, empty("empty"));
  assert.deepStrictEqual(listed.toSorted(), [
    "claudeAgent/null: direct empty hub",
    "claudeAgent/opus: direct empty",
  ]);
  const unlisted = accountRoutes(empty("a"), empty("b"));
  assert.deepStrictEqual(unlisted.toSorted(), ["claudeAgent/null: a b", "claudeAgent/opus: a b"]);
});

const cl = (used: number) => account("cl", "claudeAgent", ["claude"], weekly(used));
const cx = (used: number) => account("cx", "codex", ["gpt-a"], weekly(used));
const ag = (used: number, model = "gemini") =>
  account("ag", "antigravity", [model], weekly(used, 23, "gemini-w"));
// An Antigravity account can default to Claude, which is no second family for a Claude author.
const mixed = account("antigravity", "antigravity", ["gemini", "claude"], weekly(0, 23, "3p-w"));
const thread = { instanceId: "antigravity", model: "antigravity-default" } as never;
const work = { instanceId: "work", model: "antigravity-default" } as never;
const local = { instanceId: "pi", model: "llama-local/muse-glimmer-1.5-30b" } as never;
const opaque = account("antigravity", "antigravity", ["Orchestrator (Neon)"], weekly(0));
const only = (provider: ServerProvider, effort: string) => {
  const select = { id: "effort", type: "select", options: [{ id: effort }] };
  const capabilities = { optionDescriptors: [select] };
  return { ...provider, models: provider.models.map((m) => ({ ...m, capabilities })) } as never;
};
const policyOf = (policy: object) =>
  decodeDispatchPolicy({ crossProviderOmittedModel: "refuse", models: {}, ...policy });
const gpt = { model: "gpt-a", effort: "high" };
const gemini = { model: "gemini", effort: "low", fallbackModel: "gemini-b" };
const heavy = [{ model: "claude", effort: "max" }, gpt, { ...gemini, fallbackEffort: "high" }];
const slots = { a: { tier: 1, models: { ...heavy } }, b: { tier: 3, models: { gpt, gemini } } };
const tiers = policyOf({ tiers: slots });
const row = { providerDriver: "codex", effortOption: "effort", requireExplicitEffort: true };
const strict = { "gpt-a": { ...row, allowedEfforts: ["ultra"] } };
const ultra = policyOf({ tiers: slots, models: strict });
const both = account("ag", "antigravity", ["gemini-b", "gemini"], weekly(0));
const restricted = policyOf({ prohibitedModels: ["gpt-a"], manualOnlyModels: ["claude"] });
const claudeTier = (opus: string) => {
  const models = [
    { model: opus, effort: "max" },
    { model: "claude-sonnet", effort: "low" },
  ];
  return { tiers: { a: { tier: 1, models: { ...models } } } };
};
const aliased = policyOf(claudeTier("opus"));
const noOpus = policyOf({ ...claudeTier("claude-opus"), manualOnlyModels: ["claude-opus"] });
const claudes = account("cl", "claudeAgent", ["claude-opus", "claude-sonnet"], weekly(0));
const opus = { model: "claude-opus", effort: "max", fallbackModel: "claude-sonnet" };
const opusOrSonnet = policyOf({
  tiers: { a: { tier: 1, models: { opus: { ...opus, fallbackEffort: "low" } } } },
});
const spent = [weekly(5, 23, "seven_day"), weekly(100, 23, "seven_day_opus")];
const opusSpent = account("cl", "claudeAgent", ["claude-opus", "claude-sonnet"], ...spent);

type Review = Parameters<typeof computeReviewRouting>[0];
it.each<readonly [string, Review["author"], Review["policy"], ServerProvider[], string]>([
  ["no policy", "claude", undefined, [mixed, cx(40)], "null cx gpt-a null"],
  ["Claude on Antigravity", "codex", undefined, [mixed, cx(0)], "null antigravity claude null"],
  // `proposalReview` reads this author as Gemini by its raw selection, though it runs Claude.
  ["an aliased author", thread, undefined, [mixed, ag(0), cx(40)], "null cx gpt-a null"],
  ["an unread author", thread, undefined, [account("antigravity", "antigravity", []), cx(40)], ""],
  ["an unnamed author", work, undefined, [account("work", "antigravity", ["claude"]), cx(0)], ""],
  ["an opaque author", thread, undefined, [opaque, cx(0)], ""],
  ["a local author", local, undefined, [cx(40), cl(50)], "null cx gpt-a null"],
  ["nobody left", "claude", undefined, [mixed, cx(100)], ""],
  ["restricted models", "gemini", restricted, [cx(0), cl(0), mixed], ""],
  ["most left", "claude", tiers, [cx(50), ag(10)], "1 ag gemini low, 3 ag gemini low"],
  ["fallback", "claude", tiers, [ag(10, "gemini-b")], "1 ag gemini-b high, 3 ag gemini-b null"],
  ["refused effort", "claude", ultra, [cx(0), ag(50)], "1 ag gemini low, 3 ag gemini low"],
  ["unoffered", "claude", tiers, [only(ag(0), "max"), cx(9)], "1 cx gpt-a high, 3 cx gpt-a high"],
  ["retried", "claude", tiers, [only(both, "high")], "1 ag gemini-b high, 3 ag gemini-b null"],
  [
    "9.6% is short",
    "codex",
    tiers,
    [cl(85), ag(90.4)],
    "1 cl claude max, 3 cl claude max stand-in",
  ],
  ["a tier alias", "codex", aliased, [claudes], "1 cl claude-opus max"],
  ["the next model of a family", "codex", noOpus, [claudes], "1 cl claude-sonnet low"],
  ["a spent primary", "codex", opusOrSonnet, [opusSpent], "1 cl claude-sonnet low"],
  ["10% is not", "codex", tiers, [cl(85), ag(90)], "1 cl claude max, 3 ag gemini low"],
  ["all short", "codex", tiers, [cl(97), ag(93)], "1 ag gemini low short, 3 ag gemini low short"],
])("review routing: %s", (_name, author, policy, providers, expected) => {
  const routes = computeReviewRouting({ ...base, author, policy, providers }).map((route) => {
    const flags = `${route.standIn ? " stand-in" : ""}${route.short ? " short" : ""}`;
    return `${route.tier} ${route.providerInstanceId} ${route.model} ${route.effort}${flags}`;
  });
  assert.strictEqual(routes.join(", "), expected);
});
