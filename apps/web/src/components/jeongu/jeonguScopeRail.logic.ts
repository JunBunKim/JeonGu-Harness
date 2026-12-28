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
import type { SearchMiddleware } from "@tanstack/react-router";

export const JEONGU_SCOPE_RAIL_WIDTH_PX = 48;
const MAX_SCOPE_PARAM_LENGTH = 4_096;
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
 * The project an address names, known or not, so a missing or disconnected one shows its notice
 * instead of widening to every project.
 */
export function resolveNamedProject(pathname: string, search: unknown): string | undefined {
  // The issues page has a `scope` of its own: a tracker's.
  if (/^\/issues\/?$/.test(pathname)) return undefined;
  return parseScopeSearchParam((search as Record<string, unknown> | undefined)?.scope);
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
