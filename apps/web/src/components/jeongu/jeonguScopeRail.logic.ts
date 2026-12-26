import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

export const JEONGU_SCOPE_RAIL_WIDTH_PX = 48;
const accents = ["bg-info", "bg-success", "bg-warning", "bg-primary"];
export function scopeAccent(key: string) {
  let hash = 0;
  for (const c of key) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
  return `${accents[hash % accents.length]} text-primary-foreground`;
}

const MAX_SCOPE_PARAM_LENGTH = 4_096;
export type ActiveScope =
  | { readonly kind: "code" | "all" | "setup" | "settings" }
  | { readonly kind: "project"; readonly projectKey: string };

export interface ScopeRailProjectSource {
  readonly projectKey: string;
  readonly displayName: string;
  readonly archived: boolean;
  readonly isScratch?: boolean | undefined;
  readonly memberProjects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly archivedAt?: string | null | undefined;
    readonly isScratch?: boolean | undefined;
  }>;
}

export function parseScopeSearchParam(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || s.length > MAX_SCOPE_PARAM_LENGTH) return undefined;
  return [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) ? undefined : s;
}

export function validateThreadScopeSearch(raw: Record<string, unknown>): {
  readonly scope?: string | undefined;
} {
  return { scope: parseScopeSearchParam(raw.scope) };
}

/**
 * An explicit `?scope=` always names a project, known or not, so a missing or disconnected one
 * shows its notice instead of widening to every project.
 */
export function resolveActiveScope(
  pathname: string,
  _knownProjectKeys: ReadonlySet<string>,
  searchScope?: string,
): ActiveScope {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/settings" || path.startsWith("/settings/")) return { kind: "settings" };
  if (path === "/bots/setup") return { kind: "setup" };
  if (path === "/bots") return { kind: "all" };
  if (path.startsWith("/bots/")) {
    const seg = path.slice(6);
    if (!seg.includes("/")) {
      try {
        const key = parseScopeSearchParam(decodeURIComponent(seg));
        if (key !== undefined) return { kind: "project", projectKey: key };
      } catch {
        return { kind: "code" };
      }
    }
    return { kind: "code" };
  }
  const scope = parseScopeSearchParam(searchScope);
  return scope ? { kind: "project", projectKey: scope } : { kind: "code" };
}

/** `away` while a computer that has Bots on, or has not said yet, is not connected. */
export type BotsAvailability = "on" | "away" | "off";

export function resolveBotsAvailability(
  computers: ReadonlyArray<{
    readonly connected: boolean;
    readonly botsEnabled: boolean | undefined;
  }>,
  starting: boolean,
): BotsAvailability {
  if (computers.some((c) => c.connected && c.botsEnabled)) return "on";
  return starting || computers.some((c) => c.botsEnabled !== false) ? "away" : "off";
}

/**
 * The scope the app shell shows. While Bots are away, only an address that names a Bot scope keeps
 * one, so losing the computer never widens it to every project.
 */
export function resolveShellScope(
  bots: BotsAvailability,
  pathname: string,
  searchScope?: string,
): ActiveScope {
  if (bots === "off") return { kind: "code" };
  const scope = resolveActiveScope(pathname, new Set(), searchScope);
  return bots === "away" && scope.kind === "settings" ? { kind: "code" } : scope;
}

/**
 * The checkout a project's menu acts on. `checkout` is undefined for a project that is not open,
 * which may use `fallback`. An open one whose checkout is missing or not chosen has none.
 */
export function resolveMenuCheckout<M, F>(
  checkout: { readonly member: M | null } | undefined,
  fallback: F,
): M | F | null {
  return checkout ? checkout.member : fallback;
}

interface RailProject {
  readonly projectKey: string;
  readonly displayName: string;
  readonly pinned: boolean;
}

/** Saved places first, then by name. The input follows the Classic order, which must not show. */
function orderRailProjects<T extends RailProject>(
  projects: ReadonlyArray<T>,
  order: ReadonlyArray<string>,
): T[] {
  const ranks = new Map(order.map((key, index) => [key, index]));
  const rank = (p: T) => ranks.get(p.projectKey) ?? order.length;
  return projects.toSorted(
    (a, b) =>
      rank(a) - rank(b) ||
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }) ||
      (a.projectKey < b.projectKey ? -1 : 1),
  );
}

export function partitionRailProjects<T extends RailProject>(
  projects: ReadonlyArray<T>,
  hiddenKeys: ReadonlyArray<string>,
  order: ReadonlyArray<string>,
): { readonly pinned: T[]; readonly unpinned: T[] } {
  const visible = orderRailProjects(projects, order).filter(
    (p) => !hiddenKeys.includes(p.projectKey),
  );
  return { pinned: visible.filter((p) => p.pinned), unpinned: visible.filter((p) => !p.pinned) };
}

/**
 * The next saved order after dropping `activeKey` on `overKey`, or `order` itself when they are not
 * two projects of one section. Saved keys of projects that are offline or hidden keep their place.
 */
export function reorderRailProjects(
  projects: ReadonlyArray<RailProject>,
  order: ReadonlyArray<string>,
  activeKey: string,
  overKey: string,
): ReadonlyArray<string> {
  const active = projects.find((p) => p.projectKey === activeKey);
  const over = projects.find((p) => p.projectKey === overKey);
  if (!active || !over || active === over || active.pinned !== over.pinned) return order;
  const keys = [
    ...new Set([...order, ...orderRailProjects(projects, order).map((p) => p.projectKey)]),
  ];
  const to = keys.indexOf(overKey);
  keys.splice(keys.indexOf(activeKey), 1);
  keys.splice(to, 0, activeKey);
  return keys;
}

export function projectTileMonogram(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s/_-]+/u)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+/u, ""))
    .filter(Boolean);
  if (words.length >= 2)
    return `${[...words[0]!][0] ?? ""}${[...words[1]!][0] ?? ""}`.toUpperCase();
  return [...(words[0] ?? "")].slice(0, 2).join("").toUpperCase() || "?";
}

export function summarizeScopeRail(
  groups: ReadonlyArray<ScopeRailProjectSource>,
  countsByEnv: ReadonlyMap<EnvironmentId, WorkflowCounts>,
  labels?: ReadonlyMap<string, ProjectLabel>,
) {
  const hidden = new Set<string>();
  for (const g of groups) {
    for (const m of g.memberProjects) {
      if (g.archived || g.isScratch || m.archivedAt != null || m.isScratch) {
        hidden.add(`${m.environmentId}\0${normalizeProjectPathForComparison(m.workspaceRoot)}`);
      }
    }
  }
  const byEnvCanon = new Map<EnvironmentId, Map<string, { needsYou: number; active: number }>>();
  const allAttention = { needsYou: 0, active: 0 };
  for (const [envId, c] of countsByEnv) {
    const m = new Map<string, { needsYou: number; active: number }>();
    for (const [root, entry] of Object.entries(c.byProject ?? {})) {
      const canonical = normalizeProjectPathForComparison(root);
      if (hidden.has(`${envId}\0${canonical}`)) continue;
      allAttention.needsYou += entry.needsYou;
      allAttention.active += entry.active;
      const prev = m.get(canonical);
      m.set(canonical, {
        needsYou: (prev?.needsYou ?? 0) + entry.needsYou,
        active: (prev?.active ?? 0) + entry.active,
      });
    }
    byEnvCanon.set(envId, m);
  }
  const projects = groups
    .filter((g) => !g.archived && !g.isScratch)
    .map((g) => {
      let needsYou = 0;
      let active = 0;
      const seen = new Set<string>();
      for (const m of g.memberProjects) {
        if (m.archivedAt != null || m.isScratch) continue;
        const canonical = normalizeProjectPathForComparison(m.workspaceRoot);
        const key = `${m.environmentId}\0${canonical}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = byEnvCanon.get(m.environmentId)?.get(canonical);
        if (entry) {
          needsYou += entry.needsYou;
          active += entry.active;
        }
      }
      const label = labels?.get(g.projectKey);
      const monogram = projectTileMonogram(g.displayName);
      return {
        projectKey: g.projectKey,
        displayName: label?.text ?? g.displayName,
        monogram: label?.number ? `${[...monogram][0]}${label.number}` : monogram,
        needsYou,
        active,
      };
    });
  return { allAttention, projects };
}
