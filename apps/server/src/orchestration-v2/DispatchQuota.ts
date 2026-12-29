import type { OrchestratorMcpQuotaPoolState } from "@t3tools/contracts/orchestratorMcp";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as U from "@t3tools/shared/usageLimits";

type SP = ServerProvider;
/** `remainingPercent` and `resetsAt` come from weekly and longer windows only. */
export interface QuotaSummary {
  readonly state: OrchestratorMcpQuotaPoolState;
  readonly remainingPercent: number | null;
  readonly resetsAt: string | null;
}
type Pool = QuotaSummary;
type Srcs = ReadonlyArray<UsageLimitSourceSnapshot>;
type Window = ServerProviderUsageWindow;
const R = { full: 0, tight: 1, low: 2, unknown: 3, out: 4 } as const;
const UNKNOWN: Pool = { state: "unknown", remainingPercent: null, resetsAt: null };

const resetOf = (q: Pool) => (q.resetsAt === null ? Number.MAX_VALUE : Date.parse(q.resetsAt));

/** Better state first, then the quota that expires `soonest` or has the `most` left. */
export function compareQuota(a: Pool, b: Pool, prefer: "soonest" | "most"): number {
  const reset = resetOf(a) - resetOf(b);
  const left = (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1);
  return R[a.state] - R[b.state] || (prefer === "soonest" ? reset || left : left || reset);
}

/** `best` picks one alternative; `worst` combines limits that all apply at once. */
function pick(xs: ReadonlyArray<Pool>, order: "best" | "worst"): Pool {
  if (!xs.length) return UNKNOWN;
  if (order === "best") return xs.reduce((a, b) => (compareQuota(b, a, "most") < 0 ? b : a));
  const left = xs.flatMap((x) => x.remainingPercent ?? []);
  return {
    state: xs.reduce((a, b) => (R[b.state] > R[a.state] ? b : a)).state,
    remainingPercent: left.length ? Math.min(...left) : null,
    resetsAt: xs.reduce((a, b) => (resetOf(b) < resetOf(a) ? b : a)).resetsAt,
  };
}

function windowQuota(w: Window, now: number): Pool {
  const reset = U.resetMillis(w);
  if (reset !== null && reset <= now) return UNKNOWN;
  const out = w.usedPercent >= 100;
  // Cursor, Antigravity and HTTP sources can omit the duration; only a session is short then.
  const long = w.windowDurationMins ? w.windowDurationMins >= 24 * 60 : w.kind !== "session";
  if (!long) return { ...UNKNOWN, state: out ? "out" : "full" };
  // `U.remainingPercent` rounds for display, which would blur thresholds and ranking.
  // Twelve digits drop only float noise, so 100 - 90.4 reads as 9.6.
  const rem = Number((100 - Math.max(0, Math.min(100, w.usedPercent))).toPrecision(12));
  const usable = rem < 5 ? "low" : rem <= 20 || U.paceOf(w, now) === "ahead" ? "tight" : "full";
  const resetsAt = reset === null ? null : (w.resetsAt ?? null);
  return { state: out ? "out" : usable, remainingPercent: rem, resetsAt };
}

// Without a catalog, probe each reported pool through the same overlapping restrictions.
function probes(driver: string, windows: ReadonlyArray<Window>) {
  const targets = new Set<string>();
  for (const { id, modelIds, providerIds } of windows) {
    if (modelIds) {
      for (const model of modelIds) targets.add(model);
    } else if (providerIds) {
      for (const provider of providerIds) targets.add(`${provider}/probe`);
    } else if (driver === "antigravity") {
      if (id.startsWith("gemini-")) targets.add("gemini-probe");
      if (id.startsWith("3p-")) targets.add("claude-probe");
    } else if (driver === "cursor") {
      if (id === "autoPercentUsed") targets.add("auto");
      if (id === "apiPercentUsed" || id === "totalPercentUsed") targets.add("other");
    } else if (driver === "opencode" && id.startsWith("go_")) {
      targets.add("opencode-go/probe");
    }
  }
  return targets.size ? [...targets] : ["probe"];
}

function ofLimits(
  driver: SP["driver"],
  lim: SP["usageLimits"],
  now: number,
  slugs: ReadonlyArray<string>,
  requested: string | null,
): Pool {
  if (!lim || lim.unavailable || lim.needsUsageAccess) return UNKNOWN;
  if (lim.zeroSpendCap) return { ...UNKNOWN, state: "out" };
  const windows = U.planUsageWindows(driver, lim.windows).filter(
    (w) => w.modelIds?.length !== 0 && w.providerIds?.length !== 0,
  );
  if (!windows.length) return UNKNOWN;
  const rolling =
    driver === "claudeAgent" && windows.some((w) => w.id === "five_hour" || w.id === "seven_day");
  const limits = windows.map((w) => ({ w, quota: windowQuota(w, now) }));

  function forModel(slug: string): Pool {
    const prefix = slug.split("/", 1)[0] ?? "";
    const family =
      driver === "antigravity"
        ? /^(gemini|claude|gpt)-/i.exec(slug)?.[1]?.toLowerCase()
        : undefined;
    const states: Pool[] = [];
    const auto: Pool[] = [];
    const api: Pool[] = [];
    const total: Pool[] = [];
    for (const { w, quota } of limits) {
      if (w.providerIds && !w.providerIds.includes(prefix)) continue;
      if (
        w.modelIds &&
        !w.modelIds.includes(slug) &&
        !(requested && w.modelIds.includes(requested))
      ) {
        continue;
      }
      const { id } = w;
      if (family !== undefined) {
        if (id.startsWith("gemini-") && family !== "gemini") continue;
        if (id.startsWith("3p-") && family === "gemini") continue;
      }
      if (driver === "claudeAgent" && !U.windowLimitsModel(w, slug)) continue;
      if (rolling && id === "monthly_spend") continue;
      if (driver === "opencode" && id.startsWith("go_") && !slug.startsWith("opencode-go/")) {
        continue;
      }
      if (driver === "cursor" && id === "autoPercentUsed") auto.push(quota);
      else if (driver === "cursor" && id === "apiPercentUsed") api.push(quota);
      else if (driver === "cursor" && id === "totalPercentUsed") total.push(quota);
      else states.push(quota);
    }
    if (driver === "cursor") {
      if (!auto.length || !api.length) states.push(...total);
      if (/^(auto|default|grok|composer)/.test(slug) && auto.length) {
        const primary = pick(auto, "worst");
        states.push(api.length ? pick([primary, pick(api, "worst")], "best") : primary);
      } else states.push(...api);
    }
    return pick(states, "worst");
  }

  return pick((slugs.length ? slugs : probes(driver, windows)).map(forModel), "best");
}

function effectiveLimits(p: SP, srcs: Srcs): SP["usageLimits"] {
  const native = p.usageLimits;
  if (native && !native.unavailable && !native.needsUsageAccess) return native;
  let latest: SP["usageLimits"];
  for (const { checkedAt, quotaAccounts } of srcs) {
    const account = quotaAccounts?.find((a) => a.providerInstanceId === p.instanceId);
    if (account && (!latest || Date.parse(checkedAt) > Date.parse(latest.checkedAt))) {
      latest = { checkedAt, windows: account.windows };
    }
  }
  return latest;
}

export function summarizeProviderQuota(
  p: SP,
  srcs: Srcs,
  now: number,
  model: string | null = null,
) {
  const models = p.models ?? [];
  const slugs =
    model === null ? models.map((m) => m.slug) : [U.findCatalogModel(models, model)?.slug ?? model];
  const hubs = U.instanceHubs(p, srcs);
  if (!hubs.length) return ofLimits(p.driver, effectiveLimits(p, srcs), now, slugs, model);

  const accounts = hubs.flatMap((s) => s.accounts);
  function routedQuota(slug: string | null): Pool {
    const routed = accounts.filter(U.hubRoutes(hubs, p.driver, slug));
    const targets = slug === null ? [] : [slug];
    const states = routed.map((a) => ofLimits(a.driver, a.usageLimits, now, targets, model));
    const best = pick(states, "best");
    return best.state === "out" && hubs.some((s) => s.error) ? UNKNOWN : best;
  }
  return slugs.length ? pick(slugs.map(routedQuota), "best") : routedQuota(null);
}

export const classifyProviderQuota = (...input: Parameters<typeof summarizeProviderQuota>) =>
  summarizeProviderQuota(...input).state;
