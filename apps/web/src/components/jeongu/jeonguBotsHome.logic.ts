import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type {
  EnvironmentId,
  ScopedProjectRef,
  ScopedThreadRef,
  WorkflowCounts,
  WorkflowQuestion,
  WorkflowRun,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import type { ScopeRailProjectSource } from "./jeonguScopeRail.logic";

const tail = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const byPri = <T extends { needsYou: number; active: number; displayName: string }>(a: T, b: T) =>
  b.needsYou - a.needsYou || b.active - a.active || a.displayName.localeCompare(b.displayName);

/** Strict project:<canonicalRoot> attribution only (never assigns untagged runs to a project). */
export const scopeWorkflowsToWorkspace = (
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
  workspaceRoot: string,
) => {
  const target = normPath(workspaceRoot);
  const r = runs.filter((x) =>
    (x.tags ?? []).some((t) => t.startsWith("project:") && normPath(t.slice(8)) === target),
  );
  const ids = new Set(r.map((x) => x.runId));
  return { runs: r, questions: questions.filter((q) => ids.has(q.runId)) };
};
type CodeThread = Parameters<typeof filterVisibleThreadListThreads>[0][number] & {
  readonly snoozedUntil?: string | null;
};
export const selectProjectCodeThreads = <T extends CodeThread>(
  ts: ReadonlyArray<T>,
  refs: ReadonlyArray<ScopedProjectRef>,
  del: ReadonlySet<string>,
  now = new Date().toISOString(),
) => {
  const keys = new Set(refs.map((r) => `${r.environmentId}:${r.projectId}`));
  const vis = filterVisibleThreadListThreads(ts, {
    delegatedUnderParent: del,
    scopedProjectKeys: keys,
  });
  const [active, snoozed]: [T[], T[]] = [[], []];
  for (const t of vis) (effectiveSnoozed(t as never, { now }) ? snoozed : active).push(t);
  return { active, snoozed };
};
type Nextable = Pick<ScopedThreadRef, "environmentId"> & {
  readonly id: ScopedThreadRef["threadId"];
  readonly settledOverride?: string | null;
  readonly snoozedUntil?: string | null;
};
export const planProjectNextThread = <T extends Nextable>(
  ts: ReadonlyArray<T>,
  cur: ScopedThreadRef,
  now = new Date().toISOString(),
) => {
  const i = ts.findIndex((t) => t.environmentId === cur.environmentId && t.id === cur.threadId);
  return i < 0
    ? []
    : ts
        .slice(i + 1)
        .filter((t) => t.settledOverride !== "settled" && !effectiveSnoozed(t as never, { now }));
};

export const buildAllBoardRows = (
  groups: ReadonlyArray<ScopeRailProjectSource>,
  countsByEnv: ReadonlyMap<EnvironmentId, WorkflowCounts>,
) => {
  const byMember = new Map<string, ScopeRailProjectSource>();
  const hidden = new Set<string>();
  const rows = new Map<
    string,
    {
      projectKey: string | null;
      displayName: string;
      environmentId: EnvironmentId;
      workspaceRoot: string;
      needsYou: number;
      active: number;
      total: number;
    }
  >();
  for (const g of groups)
    for (const m of g.memberProjects) {
      const k = `${m.environmentId}\0${normPath(m.workspaceRoot)}`;
      if (g.archived || g.isScratch || m.archivedAt != null || m.isScratch) hidden.add(k);
      else byMember.set(k, g);
    }
  for (const [environmentId, counts] of countsByEnv)
    for (const [workspaceRoot, e] of Object.entries(counts.byProject ?? {})) {
      const mKey = `${environmentId}\0${normPath(workspaceRoot)}`;
      const g = byMember.get(mKey);
      if (!g && hidden.has(mKey)) continue;
      const rk = g ? `g:${g.projectKey}` : `r:${mKey}`;
      const prev = rows.get(rk);
      rows.set(rk, {
        projectKey: g?.projectKey ?? null,
        displayName: g?.displayName ?? tail(workspaceRoot),
        environmentId,
        workspaceRoot,
        needsYou: (prev?.needsYou ?? 0) + e.needsYou,
        active: (prev?.active ?? 0) + e.active,
        total: (prev?.total ?? 0) + e.total,
      });
    }
  return [...rows.values()].toSorted(byPri);
};

export const shouldShowAllBoard = (rows: ReadonlyArray<unknown>) => rows.length >= 2;

export const listSelectableProjects = (
  groups: ReadonlyArray<ScopeRailProjectSource>,
  boardRows: ReadonlyArray<{ projectKey: string | null; needsYou: number; active: number }>,
) => {
  const byKey = new Map(boardRows.flatMap((r) => (r.projectKey ? [[r.projectKey, r]] : [])));
  return groups
    .filter((g) => !g.archived && !g.isScratch)
    .map((g) => ({
      projectKey: g.projectKey,
      displayName: g.displayName,
      needsYou: byKey.get(g.projectKey)?.needsYou ?? 0,
      active: byKey.get(g.projectKey)?.active ?? 0,
    }))
    .toSorted(byPri);
};
