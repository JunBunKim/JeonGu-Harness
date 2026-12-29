import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as U from "@t3tools/shared/usageLimits";

import * as DispatchPolicy from "./DispatchPolicy.ts";
import { compareQuota, type QuotaSummary, summarizeProviderQuota } from "./DispatchQuota.ts";
import { type Family, familyOf } from "./ProposalGate.ts";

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
  /** Null when the policy configures no review tiers. */
  readonly tier: DispatchPolicy.DispatchPolicyTierNumber | null;
  readonly family: Family;
  readonly model: string;
  /** Null leaves the effort at the model's default. */
  readonly effort: string | null;
  readonly short: boolean;
  /** The tier does not list this family; the route comes from the nearest tier that does. */
  readonly standIn: boolean;
}

const ranked = <Route extends AccountRoute>(
  routes: ReadonlyArray<Route>,
  prefer: "soonest" | "most",
) =>
  routes.toSorted(
    (a, b) => compareQuota(a, b, prefer) || (a.providerInstanceId < b.providerInstanceId ? -1 : 1),
  );

const modelFamily = (model: string) => familyOf(null, null, model);

/** Usable accounts of each separately metered allowance (`bucket`), soonest-expiring quota first. */
export function computeAccountRouting({ sources, now, ...input }: RoutingInput) {
  const providers = input.providers.filter(input.canDispatch);
  // One account can report a model-scoped limit before another does, so all accounts share scopes.
  const scopes = [
    ...providers.map((provider) => provider.usageLimits),
    ...sources.flatMap((source) => source.accounts.map((account) => account.usageLimits)),
    ...sources.flatMap((source) => source.quotaAccounts ?? []),
  ].flatMap(
    (limits) => limits?.windows.filter((window) => !U.windowLimitsModel(window, null)) ?? [],
  );
  const bucketOf = (driver: string, slug: string) => {
    if (driver === "antigravity") {
      const family = modelFamily(slug);
      return family === null ? undefined : family === "gemini" ? "gemini" : "3p";
    }
    if (driver !== "claudeAgent") return null;
    const limiting = scopes.filter((window) => U.windowLimitsModel(window, slug));
    const names = new Set(limiting.map(({ id }) => id.slice(U.SCOPED_WINDOW_PREFIX.length)));
    return [...names].toSorted().join("+") || null;
  };
  const members = providers.flatMap((provider) => {
    const { driver, instanceId: providerInstanceId } = provider;
    const buckets = Map.groupBy(provider.models, ({ slug }) => bucketOf(driver, slug));
    return [...buckets].flatMap(([bucket, models]) => {
      if (bucket === undefined) return [];
      const quota = summarizeProviderQuota({ ...provider, models }, sources, now);
      return { driver, bucket, account: { providerInstanceId, ...quota } };
    });
  });
  return [...Map.groupBy(members, ({ driver, bucket }) => `${driver}:${bucket}`).values()]
    .filter((group) => group.length > 1)
    .map((group) => {
      const accounts = group.map(({ account }) => account);
      const usable = accounts.filter(({ state }) => state !== "out" && state !== "unknown");
      const { driver, bucket } = group[0]!;
      return { driver, bucket, accounts: ranked(usable, "soonest") };
    });
}

/**
 * Who should review work by `author`: one route per configured review tier, or a single route when
 * the policy has none. A tier that no other family can serve has no route.
 */
export function computeReviewRouting({
  author,
  policy,
  sources,
  now,
  ...input
}: RoutingInput & {
  readonly author: Family | Pick<ModelSelection, "instanceId" | "model">;
  readonly policy: DispatchPolicy.DispatchPolicy | undefined;
}): ReadonlyArray<ReviewRoute> {
  const driverOf = (id: string) => input.providers.find((p) => p.instanceId === id)?.driver;
  const authorFamily =
    typeof author === "string"
      ? author
      : familyOf(driverOf(author.instanceId), author.instanceId, author.model);
  if (authorFamily === null) return [];
  const providers = input.providers.filter(input.canDispatch);

  const candidate = (
    provider: ServerProvider,
    model: string,
    route: Pick<ReviewRoute, "tier" | "effort" | "standIn">,
  ): ReadonlyArray<ReviewRoute> => {
    const { driver, models, instanceId: providerInstanceId } = provider;
    const family = modelFamily(model);
    if (family === null || family === authorFamily) return [];
    const check = { policy, driver, models, canonicalModel: model, isNonDirectRun: true };
    if (DispatchPolicy.checkTurnStartModelPolicy(check) !== undefined) return [];
    const quota = summarizeProviderQuota(provider, sources, now, model);
    if (quota.state === "out") return [];
    const usable = quota.state === "full" || quota.state === "tight";
    const short = !usable || (quota.remainingPercent ?? 100) < 10;
    return [{ ...route, family, providerInstanceId, model, short, ...quota }];
  };

  const tiers = policy?.tiers;
  const reviewTiers = ([1, 2, 3] as const).filter((tier) => tiers?.has(tier));
  if (tiers === undefined || reviewTiers.length === 0) {
    const defaults = providers.flatMap((provider) => {
      const model = provider.models.find(({ isDefault }) => isDefault) ?? provider.models[0];
      const route = { tier: null, effort: null, standIn: false };
      return model ? candidate(provider, model.slug, route) : [];
    });
    return ranked(defaults, "most").slice(0, 1);
  }

  return reviewTiers.flatMap((tier) => {
    const families = new Set<Family>([authorFamily]);
    const nearest = [...tiers.values()].toSorted(
      (a, b) => Math.abs(a.tier - tier) - Math.abs(b.tier - tier) || a.tier - b.tier,
    );
    const picks = nearest.flatMap((source) =>
      [...source.models.values()].flatMap((route) => {
        const family = modelFamily(route.model);
        if (family === null || families.has(family)) return [];
        families.add(family);
        const accounts = providers.flatMap((provider) => {
          const primary = U.findCatalogModel(provider.models, route.model);
          const model = primary ?? U.findCatalogModel(provider.models, route.fallbackModel ?? "");
          if (model === undefined) return [];
          // The tier's effort belongs to the driver that the policy names for the model.
          const owner = policy?.models.get(model.slug)?.providerDriver ?? provider.driver;
          if (owner !== provider.driver) return [];
          const effort = primary ? route.effort : (route.fallbackEffort ?? null);
          return candidate(provider, model.slug, { tier, effort, standIn: source.tier !== tier });
        });
        const healthy = accounts.filter(({ short }) => !short);
        const [pick] = healthy.length ? ranked(healthy, "soonest") : ranked(accounts, "most");
        return pick ?? [];
      }),
    );
    const healthy = picks.filter(({ short }) => !short);
    const listed = healthy.filter(({ standIn }) => !standIn);
    const choices = [listed, healthy].find((group) => group.length > 0) ?? picks;
    return ranked(choices, "most").slice(0, 1);
  });
}
