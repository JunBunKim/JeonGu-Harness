import { projectTileMonogram } from "@t3tools/client-runtime/bot-team";
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type { SearchMiddleware } from "@tanstack/react-router";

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

export interface ProjectScopeSearch {
  readonly scope?: string | undefined;
}

export function validateThreadScopeSearch(raw: Record<string, unknown>): ProjectScopeSearch {
  // An absent key stays absent, so `carryProjectScope` can tell it from a scope that was cleared.
  return Object.hasOwn(raw, "scope") ? { scope: parseScopeSearchParam(raw.scope) } : {};
}

/**
 * Keeps the chosen project on an address that says nothing about one, wherever a thread is opened
 * from. Name `scope`, also as undefined, to choose another project or none.
 */
export function carryProjectScope<S extends object>({
  search,
  next,
}: Parameters<SearchMiddleware<S>>[0]): S {
  const result = next(search);
  // `who` is on every issues address, whose `scope` is a tracker's.
  if (Object.hasOwn(result, "scope") || Object.hasOwn(search, "who")) return result;
  const scope = parseScopeSearchParam((search as ProjectScopeSearch).scope);
  return scope === undefined ? result : { ...result, scope };
}

/**
 * An explicit `?scope=` always names a project, known or not, so a missing or disconnected one
 * shows its notice instead of widening to every project.
 */
export function resolveActiveScope(pathname: string, searchScope?: string): ActiveScope {
  const path = pathname.replace(/\/+$/, "") || "/";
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
  // The issues page has a `scope` of its own: a tracker's.
  const scope = path === "/issues" ? undefined : parseScopeSearchParam(searchScope);
  if (scope) return { kind: "project", projectKey: scope };
  return { kind: path === "/settings" || path.startsWith("/settings/") ? "settings" : "code" };
}

/** `away` while a computer that has Bots on is not connected, `unknown` while one has not said. */
export type BotsAvailability = "on" | "away" | "unknown" | "off";

export function resolveBotsAvailability(
  computers: ReadonlyArray<{
    readonly connected: boolean;
    readonly botsEnabled: boolean | undefined;
  }>,
  starting: boolean,
): BotsAvailability {
  if (computers.some((c) => c.connected && c.botsEnabled)) return "on";
  if (computers.some((c) => c.botsEnabled)) return "away";
  return starting || computers.some((c) => c.botsEnabled === undefined) ? "unknown" : "off";
}

/** Whether a thread in a chosen project follows Bot rules: it stays on its checkout or refuses. */
export const botRulesApply = (bots: BotsAvailability) => bots === "on" || bots === "away";

const isBotPath = (pathname: string) => pathname === "/bots" || pathname.startsWith("/bots/");

/** Whether bot buttons, lists and counts show. An open bot page keeps them while Bots are away. */
export const botsShown = (bots: BotsAvailability, pathname: string) =>
  bots === "on" || (bots !== "off" && isBotPath(pathname));

/** What can put a project in charge of the sidebar: the project bar while it shows, and Bots. */
export interface ShellScopes {
  readonly projectBar: boolean;
  readonly bots: BotsAvailability;
}

/**
 * The scope the app shell shows. While Bots are away, an address that names a scope keeps it, so
 * losing the computer never widens it to every project. The bar shows a thread's project without
 * them, and never opens a page of theirs.
 */
export function resolveShellScope(
  { projectBar, bots }: ShellScopes,
  pathname: string,
  searchScope?: string,
): ActiveScope {
  const shows = isBotPath(pathname) ? bots !== "off" : projectBar || botRulesApply(bots);
  if (!shows) return { kind: "code" };
  const scope = resolveActiveScope(pathname, searchScope);
  return bots !== "on" && scope.kind === "settings" ? { kind: "code" } : scope;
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

export interface Attention {
  readonly needsYou: number;
  readonly active: number;
}

/** What one thread adds to its project's dot, from `asleepUntil` (epoch ms) on when it is snoozed. */
export interface ThreadAttention {
  readonly project: string;
  readonly kind: keyof Attention;
  readonly asleepUntil: number | null;
}

const ATTENTION_BY_STATUS: Partial<Record<ThreadListStatus, keyof Attention>> = {
  approval: "needsYou",
  input: "needsYou",
  action: "needsYou",
  request: "needsYou",
  preparing: "active",
  working: "active",
};
// Before every wake time, so a snooze is read here and timed by `countThreadAttention`.
const EPOCH = new Date(0).toISOString();

type AttentionThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "archivedAt" | "lineage"
> &
  ThreadListStatusInput &
  ThreadSnoozeShell;

/** Null for a thread that neither waits for the user nor works. */
export function threadAttention(thread: AttentionThread): ThreadAttention | null {
  const { lineage } = thread;
  // A subagent's work and requests already show on its parent.
  const isSubagent = lineage.relationshipToParent === "subagent" && lineage.sideChat !== true;
  if (thread.archivedAt !== null || isSubagent) return null;
  const kind = ATTENTION_BY_STATUS[resolveThreadListStatus(thread)];
  if (kind === undefined) return null;
  const isAsleep = effectiveSnoozed(thread, { now: EPOCH });
  return {
    project: `${thread.environmentId}:${thread.projectId}`,
    kind,
    asleepUntil: isAsleep ? Date.parse(thread.snoozedUntil!) : null,
  };
}

export function countThreadAttention(
  threads: ReadonlyArray<ThreadAttention>,
  nowMs: number,
): ReadonlyMap<string, Attention> {
  const byProject = new Map<string, Attention>();
  for (const { project, kind, asleepUntil } of threads) {
    if (asleepUntil !== null && asleepUntil > nowMs) continue;
    const counted = byProject.get(project) ?? { needsYou: 0, active: 0 };
    byProject.set(project, { ...counted, [kind]: counted[kind] + 1 });
  }
  return byProject;
}

export function sumAttention(
  refs: ReadonlyArray<{ readonly environmentId: string; readonly projectId: string }>,
  byProject: ReadonlyMap<string, Attention>,
): Attention {
  let needsYou = 0;
  let active = 0;
  for (const { environmentId, projectId } of refs) {
    const counted = byProject.get(`${environmentId}:${projectId}`);
    needsYou += counted?.needsYou ?? 0;
    active += counted?.active ?? 0;
  }
  return { needsYou, active };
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
