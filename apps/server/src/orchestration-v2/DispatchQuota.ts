import type * as C from "@t3tools/contracts";
import * as U from "@t3tools/shared/usageLimits";

type SP = C.ServerProvider;
type Pool = C.OrchestratorMcpQuotaPoolState;
type Srcs = ReadonlyArray<C.UsageLimitSourceSnapshot>;
const R = { full: 0, tight: 1, low: 2, unknown: 3, out: 4 } as const;
const pick = (xs: ReadonlyArray<Pool>, worst: boolean): Pool =>
  xs.reduce((a, b) => ((worst ? R[b] > R[a] : R[b] < R[a]) ? b : a));

function ofLimits(p: SP, lim: SP["usageLimits"], now: number, model: string | null): Pool {
  if (!lim || lim.unavailable || lim.needsUsageAccess) return "unknown";
  const ex = U.exhaustedUsageWindow({ ...p, usageLimits: lim }, now, model);
  if (lim.zeroSpendCap || ex) return "out";
  const claude = p.driver === "claudeAgent";
  const roll = claude && lim.windows.some((x) => x.id === "five_hour" || x.id === "seven_day");
  const pfx = model?.split("/")[0] ?? "";
  const states: Array<Pool> = [];
  for (const w of U.planUsageWindows(p.driver, lim.windows)) {
    if (roll && w.id === "monthly_spend") continue;
    const skip = model
      ? w.modelIds?.includes(model) === false ||
        w.providerIds?.includes(pfx) === false ||
        (claude && !U.windowLimitsModel(w, model))
      : w.modelIds || w.providerIds || (claude && w.id.startsWith("seven_day_"));
    if (skip) continue;
    if (Date.parse(w.resetsAt ?? "") <= now) states.push("unknown");
    else if (w.usedPercent < 100) {
      const rem = U.remainingPercent(w);
      states.push(rem < 5 ? "low" : rem <= 20 || U.paceOf(w, now) === "ahead" ? "tight" : "full");
    }
  }
  return states.length ? pick(states, true) : "unknown";
}

export function classifyProviderQuota(p: SP, srcs: Srcs, now: number, model: string | null = null) {
  const hubs = U.instanceHubs(p, srcs);
  if (hubs.length) {
    const routed = hubs.flatMap((s) => s.accounts).filter(U.hubRoutes(hubs, p.driver, model));
    if (!routed.length) return "unknown";
    const xs = routed.map((a) => ofLimits({ ...p, driver: a.driver }, a.usageLimits, now, model));
    const best = pick(xs, false);
    return best === "out" && hubs.some((s) => s.error) ? "unknown" : best;
  }
  const accts = srcs.flatMap((s) => s.quotaAccounts ?? []);
  const q = p.usageLimits ? undefined : accts.find((a) => a.providerInstanceId === p.instanceId);
  const checkedAt = srcs[0]?.checkedAt ?? p.checkedAt;
  return ofLimits(p, p.usageLimits ?? (q && { checkedAt, windows: q.windows }), now, model);
}
