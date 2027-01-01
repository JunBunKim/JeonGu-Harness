import { ANTIGRAVITY_DEFAULT_MODEL, type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as U from "@t3tools/shared/usageLimits";

import * as DispatchPolicy from "./DispatchPolicy.ts";
import { compareQuota, type QuotaSummary, summarizeProviderQuota } from "./DispatchQuota.ts";
import { authorFamilyOf, type Family, familyOf } from "./ProposalGate.ts";

interface RoutingInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly now: number;
  /** The caller's own dispatch check: enabled for its project, healthy and orchestration-capable. */
  readonly canDispatch: (provider: ServerProvider) => boolean;
}

interface AccountRoute extends QuotaSummary {
  readonly providerInstanceId: ServerProvider["instanceId"];
}

export interface ReviewRoute extends AccountRoute {
  readonly tier: DispatchPolicy.DispatchPolicyTierNumber | null;
  readonly family: Family;
  readonly model: string;
  /** Null leaves the effort at the model's default. */
  readonly effort: string | null;
  readonly short: boolean;
  /** The tier has no route for this family; this one comes from the nearest tier that does. */
  readonly standIn: boolean;
}

const EFFORT_OPTION = /^(effort|reasoningEffort|thought_level)$/;
const ranked = <Route extends AccountRoute>(routes: Route[], prefer: "soonest" | "most") =>
  routes.toSorted((a, b) => {
    const [idA, idB] = [a.providerInstanceId, b.providerInstanceId];
    return compareQuota(a, b, prefer) || Number(idA > idB) - Number(idA < idB);
  });
const modelFamily = (model: string) => familyOf(null, null, model);

/** Usable accounts of each separately metered allowance (`bucket`), soonest-expiring quota first. */
export function computeAccountRouting({ sources, now, ...input }: RoutingInput) {
  const providers = input.providers.filter(input.canDispatch);
  // One account can report a model-scoped limit before another does, so all accounts share scopes.
  const windows = [
    ...providers.map((provider) => provider.usageLimits),
    ...sources.flatMap((source) => source.accounts.map((account) => account.usageLimits)),
    ...sources.flatMap((source) => source.quotaAccounts ?? []),
  ].flatMap((limits) => limits?.windows ?? []);
  const scopes = windows.filter((window) => !U.windowLimitsModel(window, null));
  const bucketOf = (driver: string, slug: string) => {
    const family = modelFamily(slug);
    if (driver === "antigravity") return family === "gemini" ? family : family ? "3p" : undefined;
    if (driver !== "claudeAgent") return null;
    const limiting = scopes.filter((window) => U.windowLimitsModel(window, slug));
    const names = new Set(limiting.map(({ id }) => id.slice(U.SCOPED_WINDOW_PREFIX.length)));
    return [...names].toSorted().join("+") || null;
  };
  const named = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const scoped = scopes.map(({ id }) => `claude-${id.slice(U.SCOPED_WINDOW_PREFIX.length)}`);
  const probes = new Map([
    ["antigravity", ["gemini-", "claude-"]],
    ["claudeAgent", ["claude-", ...scoped]],
  ]);
  /** An instance that lists no models still accepts one, so it joins every bucket it may serve. */
  const servedBy = (provider: ServerProvider): ReadonlyArray<ServerProviderModel> => {
    const { driver, models } = provider;
    if (models.length > 0) return models;
    const hubs = U.instanceHubs(provider, sources);
    const accounts = hubs.flatMap((hub) => hub.accounts.filter((a) => a.driver === driver));
    // A hub answers for a model none of its accounts list with any account, so ask only for these.
    const routed = new Set(accounts.flatMap((account) => account.models ?? []));
    if (routed.size > 0) return [...routed].map(named);
    const pools = probes.get(driver);
    if (pools === undefined) return [];
    const siblings = providers.flatMap((p) => (p.driver === driver ? p.models : []));
    const covered = new Set(siblings.map(({ slug }) => bucketOf(driver, slug)));
    const missing = pools.filter((slug) => !covered.has(bucketOf(driver, slug)));
    return [...siblings, ...missing.map(named)];
  };
  const members = providers.flatMap((provider) => {
    const { driver, instanceId: providerInstanceId } = provider;
    const served = servedBy(provider);
    const buckets = Map.groupBy(served, ({ slug }) => bucketOf(driver, slug));
    if (served.length === 0) buckets.set(null, []);
    return [...buckets].flatMap(([bucket, models]) => {
      if (bucket === undefined) return [];
      const quota = summarizeProviderQuota({ ...provider, models }, sources, now);
      return { driver, bucket, account: { providerInstanceId, ...quota } };
    });
  });
  return [...Map.groupBy(members, ({ driver, bucket }) => `${driver}:${bucket}`).values()]
    .filter((group) => group.length > 1)
    .map((group) => {
      const { driver, bucket } = group[0]!;
      const accounts = group.map(({ account }) => account);
      const usable = accounts.filter(({ state }) => state !== "out" && state !== "unknown");
      return { driver, bucket, accounts: ranked(usable, "soonest") };
    });
}

/** Whether dispatch accepts the effort: the policy row allows it and the live model offers it. */
const acceptsEffort = (
  row: DispatchPolicy.DispatchPolicyModel | undefined,
  { capabilities }: ServerProviderModel,
  effort: string | null,
) => {
  if (effort === null) return !row?.requireExplicitEffort;
  const allowed = row?.lockedEffort === undefined ? row?.allowedEfforts : [row.lockedEffort];
  if (allowed?.includes(effort) === false) return false;
  const id = row?.effortOption;
  const offers = (option: ProviderOptionDescriptor) =>
    option.type === "select" &&
    (id ? option.id === id : option.role === "reasoning" || EFFORT_OPTION.test(option.id)) &&
    option.options.some((choice) => choice.id === effort);
  return capabilities?.optionDescriptors?.some(offers) ?? true;
};

/**
 * Who should review work by `author`: one route per configured review tier, or a single route when
 * the policy has none. A tier that no other family can serve has no route.
 */
export function computeReviewRouting(
  input: RoutingInput & {
    readonly author: Family | Pick<ModelSelection, "instanceId" | "model">;
    readonly policy: DispatchPolicy.DispatchPolicy | undefined;
  },
): ReadonlyArray<ReviewRoute> {
  const { author, policy } = input;
  /** The family that runs and the one `proposalReview` reads from the raw selection. */
  const familiesOf = ({ instanceId, model }: Exclude<typeof author, string>) => {
    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    const slug = U.findCatalogModel(provider?.models ?? [], model)?.slug ?? model;
    // Antigravity serves several families, so only the model can tell which one runs.
    const mixed = provider?.driver === "antigravity" || model === ANTIGRAVITY_DEFAULT_MODEL;
    const [driver, account] = mixed ? [null, null] : [provider?.driver ?? null, instanceId];
    return [
      authorFamilyOf({ provider: driver, providerInstanceId: account, model: slug }),
      authorFamilyOf({ provider: null, providerInstanceId: instanceId, model }),
    ];
  };
  const authorFamilies = new Set(typeof author === "string" ? [author] : familiesOf(author));
  // `proposalReview` refuses every reviewer when it cannot tell the author's family.
  if (authorFamilies.has(null)) return [];
  const providers = input.providers.filter(input.canDispatch);

  /** The first of `choices` that dispatch accepts on the instance and that has quota left. */
  const candidate = (
    provider: ServerProvider,
    choices: ReadonlyArray<readonly [model: string | undefined, effort: string | null]>,
    route: Pick<ReviewRoute, "tier" | "standIn">,
  ): ReadonlyArray<ReviewRoute> => {
    const { driver, models, instanceId: providerInstanceId } = provider;
    for (const [name = "", wanted] of choices) {
      const found = U.findCatalogModel(models, name);
      const family = found ? modelFamily(found.slug) : null;
      if (!found || family === null || authorFamilies.has(family)) continue;
      const model = found.slug;
      const row = DispatchPolicy.policyRow(policy, driver, model);
      const effort = wanted ?? row?.lockedEffort ?? null;
      // A tier's effort belongs to the driver that the policy names for the model.
      if (!row && effort !== null && policy?.models.has(model)) continue;
      const check = { policy, driver, models, canonicalModel: model, isNonDirectRun: true };
      if (DispatchPolicy.checkTurnStartModelPolicy(check) !== undefined) continue;
      if (!acceptsEffort(row, found, effort)) continue;
      const quota = summarizeProviderQuota(provider, input.sources, input.now, model);
      if (quota.state === "out") continue;
      const healthy = quota.state === "full" || quota.state === "tight";
      const short = !healthy || (quota.remainingPercent ?? 100) < 10;
      return [{ ...route, family, providerInstanceId, model, effort, short, ...quota }];
    }
    return [];
  };

  const tiers = policy?.tiers;
  const reviewTiers = ([1, 2, 3] as const).filter((tier) => tiers?.has(tier));
  if (tiers === undefined || reviewTiers.length === 0) {
    const defaults = providers.flatMap((provider) => {
      const model = provider.models.find(({ isDefault }) => isDefault) ?? provider.models[0];
      return candidate(provider, [[model?.slug, null]], { tier: null, standIn: false });
    });
    return ranked(defaults, "most").slice(0, 1);
  }

  return reviewTiers.flatMap((tier) => {
    const nearest = [...tiers.values()].toSorted(
      (a, b) => Math.abs(a.tier - tier) - Math.abs(b.tier - tier) || a.tier - b.tier,
    );
    const picks: ReviewRoute[] = [];
    for (const source of nearest) {
      const flags = { tier, standIn: source.tier !== tier };
      const settled = new Set(picks.map(({ family }) => family));
      const routes = [...source.models.values()].flatMap((route) => {
        const { model, effort, fallbackModel, fallbackEffort = null } = route;
        const choices = [[model, effort] as const, [fallbackModel, fallbackEffort] as const];
        return providers.flatMap((provider) => candidate(provider, choices, flags));
      });
      const open = routes.filter(({ family }) => !settled.has(family));
      for (const family of Map.groupBy(open, (route) => route.family).values()) {
        const healthy = family.filter(({ short }) => !short);
        const best = healthy.length ? ranked(healthy, "soonest") : ranked(family, "most");
        picks.push(...best.slice(0, 1));
      }
    }
    // A healthy listed family, then a healthy stand-in, then whichever can still run.
    const order = picks.map((pick) => (pick.short ? 2 : pick.standIn ? 1 : 0));
    const first = picks.filter((_pick, index) => order[index] === Math.min(...order));
    return ranked(first, "most").slice(0, 1);
  });
}
