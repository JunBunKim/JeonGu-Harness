import type { EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import type { ScopeRailProjectSource } from "./jeonguScopeRail.logic";

const tail = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const byPri = <T extends { needsYou: number; active: number; displayName: string }>(a: T, b: T) =>
  b.needsYou - a.needsYou || b.active - a.active || a.displayName.localeCompare(b.displayName);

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
