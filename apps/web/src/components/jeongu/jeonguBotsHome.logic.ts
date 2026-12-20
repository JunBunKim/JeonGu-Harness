import type { BotQuickDmPin, EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import type { ScopeRailProjectSource } from "./jeonguScopeRail.logic";

type BoardRow = {
  projectKey: string | null;
  displayName: string;
  environmentId: EnvironmentId;
  workspaceRoot: string;
  needsYou: number;
  active: number;
  total: number;
};

const pinKey = (p: BotQuickDmPin) => `${p.environmentId}\0${normPath(p.workspaceRoot)}\0${p.botId}`;
const tail = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const live = (gs: ReadonlyArray<ScopeRailProjectSource>) =>
  gs.filter((g) => !g.archived && !g.isScratch);
const byPri = <T extends { needsYou: number; active: number; displayName: string }>(a: T, b: T) =>
  b.needsYou - a.needsYou || b.active - a.active || a.displayName.localeCompare(b.displayName);

export const toggleBotQuickDmPin = (
  pins: ReadonlyArray<BotQuickDmPin>,
  candidate: BotQuickDmPin,
): ReadonlyArray<BotQuickDmPin> => {
  const k = pinKey(candidate);
  return pins.some((p) => pinKey(p) === k)
    ? pins.filter((p) => pinKey(p) !== k)
    : [...pins, candidate];
};

export const buildAllBoardRows = (
  groups: ReadonlyArray<ScopeRailProjectSource>,
  countsByEnv: ReadonlyMap<EnvironmentId, WorkflowCounts>,
): ReadonlyArray<BoardRow> => {
  const byMember = new Map<string, ScopeRailProjectSource>();
  for (const g of live(groups))
    for (const m of g.memberProjects)
      byMember.set(`${m.environmentId}\0${normPath(m.workspaceRoot)}`, g);
  const rows = new Map<string, BoardRow>();
  for (const [envId, counts] of countsByEnv) {
    for (const [root, e] of Object.entries(counts.byProject ?? {})) {
      const mKey = `${envId}\0${normPath(root)}`;
      const g = byMember.get(mKey);
      const rk = g ? `g:${g.projectKey}` : `r:${mKey}`;
      const prev = rows.get(rk);
      rows.set(rk, {
        projectKey: g?.projectKey ?? null,
        displayName: g?.displayName ?? tail(root),
        environmentId: envId,
        workspaceRoot: root,
        needsYou: (prev?.needsYou ?? 0) + e.needsYou,
        active: (prev?.active ?? 0) + e.active,
        total: (prev?.total ?? 0) + e.total,
      });
    }
  }
  return [...rows.values()].toSorted(byPri);
};

export function listSelectableProjects(
  groups: ReadonlyArray<ScopeRailProjectSource>,
  boardRows: ReadonlyArray<BoardRow>,
) {
  const byKey = new Map(boardRows.flatMap((r) => (r.projectKey ? [[r.projectKey, r]] : [])));
  return live(groups)
    .map((g) => ({
      projectKey: g.projectKey,
      displayName: g.displayName,
      needsYou: byKey.get(g.projectKey)?.needsYou ?? 0,
      active: byKey.get(g.projectKey)?.active ?? 0,
    }))
    .toSorted(byPri);
}

export function resolveQuickDmPinTarget(
  pin: BotQuickDmPin,
  groups: ReadonlyArray<ScopeRailProjectSource>,
) {
  const target = normPath(pin.workspaceRoot);
  const hit = live(groups).find((g) =>
    g.memberProjects.some(
      (m) => m.environmentId === pin.environmentId && normPath(m.workspaceRoot) === target,
    ),
  );
  return hit
    ? { projectKey: hit.projectKey, projectName: hit.displayName }
    : { projectKey: null, projectName: tail(pin.workspaceRoot) };
}
