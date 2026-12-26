import {
  derivePhysicalProjectKeyFromPath,
  type ProjectLabel,
} from "@t3tools/client-runtime/state/project-grouping";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { BotQuickDmPin } from "@t3tools/contracts/settings";
import type {
  WorkflowCounts,
  WorkflowOpenQuestion,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import type { ScopeRailProjectSource } from "./jeonguScopeRail.logic";
import type { BotComputers } from "./useBotsEnabled";

// oxlint-disable t3code/no-untranslated-copy -- JeonGu-only notices defer gt-react translations until post-release
/** Why nothing can be said about bots or runs yet. Undefined once a computer is connected. */
export const computersNotice = ({ status }: Pick<BotComputers, "status">) =>
  status === "starting"
    ? "Connecting to your computers…"
    : status === "none"
      ? "No computer is connected. This page fills in when one connects."
      : undefined;
/** Why a project is not in the list. Undefined when no computer has it. */
export const missingProjectNotice = (computers: BotComputers) => {
  if (computers.status === "none") return computersNotice(computers);
  if (computers.projects === "loading") return "Loading your projects…";
  return computers.projects === "partial"
    ? "No connected computer has this project. It may be on one that is offline."
    : undefined;
};
// oxlint-enable t3code/no-untranslated-copy

const tail = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const byPri = <T extends { needsYou: number; active: number; displayName: string }>(a: T, b: T) =>
  b.needsYou - a.needsYou || b.active - a.active || a.displayName.localeCompare(b.displayName);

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
type Parked = { readonly settledOverride?: string | null; readonly snoozedUntil?: string | null };
export const isThreadParked = (t: Parked, now: string) =>
  t.settledOverride === "settled" || effectiveSnoozed(t as never, { now });
type VisThread = Parameters<typeof filterVisibleThreadListThreads>[0][number] & Parked;
export const selectProjectCodeThreads = <T extends VisThread>(
  ts: ReadonlyArray<T>,
  refs: ReadonlyArray<ScopedProjectRef>,
  del: ReadonlySet<string>,
  now = new Date().toISOString(),
) => {
  const scopedProjectKeys = new Set(refs.map((r) => `${r.environmentId}:${r.projectId}`));
  const vis = filterVisibleThreadListThreads(ts, { delegatedUnderParent: del, scopedProjectKeys });
  const [active, snoozed, settled]: [T[], T[], T[]] = [[], [], []];
  for (const t of vis) {
    if (effectiveSnoozed(t as never, { now })) snoozed.push(t);
    else if (t.settledOverride === "settled") settled.push(t);
    else active.push(t);
  }
  return { active, snoozed, settled };
};
export const planProjectNextThread = <
  T extends { environmentId: EnvironmentId; id: string } & Parked,
>(
  ts: ReadonlyArray<T>,
  cur: ScopedThreadRef,
  now = new Date().toISOString(),
) => {
  const i = ts.findIndex((t) => t.environmentId === cur.environmentId && t.id === cur.threadId);
  return i < 0 ? [] : ts.slice(i + 1).filter((t) => !isThreadParked(t, now));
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

export function homeStage(
  groups: readonly ScopeRailProjectSource[],
  sources: readonly ({ env: EnvironmentId } & Pick<WorkflowRunsSnapshot, "runs" | "questions">)[],
  filter: EnvironmentId | null,
) {
  const visible = sources.filter((s) => !filter || s.env === filter);
  const roots = new Map<string, { projectKey: string; displayName: string; root: string }>();
  const idle = new Map<string, { env?: EnvironmentId; root?: string }>();
  for (const { archived, isScratch, projectKey, displayName, memberProjects } of groups) {
    if (archived || isScratch) continue;
    const live = memberProjects.filter(
      (m) => !m.archivedAt && !m.isScratch && (!filter || m.environmentId === filter),
    );
    for (const { environmentId, workspaceRoot } of live) {
      if (!visible.some((s) => s.env === environmentId)) continue;
      const root = normPath(workspaceRoot);
      roots.set(`${environmentId}\0${root}`, { projectKey, displayName, root });
      idle.set(projectKey, live.length > 1 ? {} : { env: environmentId, root });
    }
  }
  const rows = visible.flatMap(({ env, runs, questions }) => {
    const byRun = new Map<string, WorkflowOpenQuestion[]>();
    for (const q of questions) byRun.set(q.runId, [...(byRun.get(q.runId) ?? []), q]);
    return runs.map((run) => {
      const { runId, status } = run;
      const open = byRun.get(runId) ?? [];
      const active = status === "running" || status === "waiting" || status === "paused";
      const unattended = status === "paused" ? "Held" : "Working";
      const column = !active ? "Ended" : open.length ? "Needs You" : unattended;
      const lookup = (tag: string) => {
        const path = /^(?:project|room):(.+)$/.exec(tag)?.[1];
        return path ? roots.get(`${env}\0${normPath(path)}`) : undefined;
      };
      const project = run.tags?.map(lookup).find((p) => p !== undefined);
      if (active && project) idle.delete(project.projectKey);
      return { key: JSON.stringify([env, runId]), env, run, open, project, column };
    });
  });
  const projects = listSelectableProjects(groups, []).flatMap(({ projectKey, displayName }) => {
    const search = idle.get(projectKey);
    return search ? [{ projectKey, displayName, search }] : [];
  });
  return { rows, idle: projects };
}

/** Where one checkout of a project with a shared name is. Undefined when its name is enough. */
export const checkoutPlace = (label: ProjectLabel | undefined, env: EnvironmentId, root: string) =>
  label?.checkoutPlaces.get(derivePhysicalProjectKeyFromPath(env, root));

/**
 * The computer of one checkout, told apart from the project's other checkouts. Every screen names
 * it through here. `plainName` shows only if no project has the checkout, like a pin left behind.
 */
export const checkoutComputer = (
  label: ProjectLabel | undefined,
  env: EnvironmentId,
  root: string,
  plainName: string,
) => label?.computers.get(derivePhysicalProjectKeyFromPath(env, root)) ?? plainName;

/** What to show beside a project's name for one checkout: `checkoutPlace`, else its computer. */
export const checkoutName = (...checkout: Parameters<typeof checkoutComputer>) => {
  const [label, env, root] = checkout;
  return checkoutPlace(label, env, root) ?? checkoutComputer(...checkout);
};

const pinKey = (p: BotQuickDmPin) => `${p.environmentId}\0${normPath(p.workspaceRoot)}\0${p.botId}`;
export const isBotQuickDmPinned = (pins: ReadonlyArray<BotQuickDmPin>, target: BotQuickDmPin) =>
  pins.some((p) => pinKey(p) === pinKey(target));
export const toggleBotQuickDmPin = (
  pins: ReadonlyArray<BotQuickDmPin>,
  target: BotQuickDmPin,
): BotQuickDmPin[] => {
  const k = pinKey(target);
  return pins.some((p) => pinKey(p) === k)
    ? pins.filter((p) => pinKey(p) !== k)
    : [...pins, { ...target, workspaceRoot: normPath(target.workspaceRoot) }];
};
export const resolvePinnedBotTarget = (
  groups: ReadonlyArray<ScopeRailProjectSource>,
  pin: BotQuickDmPin,
) => {
  const target = normPath(pin.workspaceRoot);
  for (const g of groups) {
    if (g.archived || g.isScratch) continue;
    const live = g.memberProjects.filter((m) => m.archivedAt == null && !m.isScratch);
    const member = live.find(
      (m) => m.environmentId === pin.environmentId && normPath(m.workspaceRoot) === target,
    );
    if (member) {
      return {
        group: g,
        member,
        disambiguate: live.length > 1,
        sameEnvCount: live.filter((m) => m.environmentId === pin.environmentId).length,
        search: { bot: pin.botId, env: pin.environmentId, root: target },
      };
    }
  }
  return null;
};
type PinNaming = readonly [
  pin: BotQuickDmPin,
  resolved: ReturnType<typeof resolvePinnedBotTarget>,
  envLabel: (id: EnvironmentId) => string,
  label?: ProjectLabel | undefined,
];
/** Which checkout of its project a pin is on. Undefined when the project's name is enough. */
export const quickDmPinPlace = (...[pin, resolved, envLabel, label]: PinNaming) => {
  const { environmentId: env, workspaceRoot: root } = pin;
  const place = checkoutPlace(label, env, root);
  if (place || !resolved?.disambiguate) return place;
  const computer = checkoutComputer(label, env, root, envLabel(env));
  return resolved.sameEnvCount > 1 ? `${computer} · ${normPath(root)}` : computer;
};
export const formatQuickDmPinLabel = (...naming: PinNaming) => {
  const [pin, resolved, envLabel] = naming;
  if (!resolved)
    return `${pin.botId} (${envLabel(pin.environmentId)} · ${tail(pin.workspaceRoot)})`;
  const place = quickDmPinPlace(...naming);
  return `${resolved.group.displayName}${place ? ` (${place})` : ""} · ${pin.botId}`;
};
/** Rows for pins shown without their project. It is added when two would otherwise read the same. */
export const describePins = (
  pins: ReadonlyArray<BotQuickDmPin>,
  groups: ReadonlyArray<ScopeRailProjectSource>,
  labels: ReadonlyMap<string, ProjectLabel>,
  envLabel: (id: EnvironmentId) => string,
) => {
  const rows = pins.map((pin) => {
    const { environmentId: env, workspaceRoot: root, botId } = pin;
    const group = resolvePinnedBotTarget(groups, pin)?.group;
    const checkout = [group && labels.get(group.projectKey), env, root, envLabel(env)] as const;
    const detail = `${checkoutComputer(...checkout)} · ${root}`;
    const full = group ? `${group.displayName} · ${checkoutName(...checkout)} · ${root}` : detail;
    return { pin, detail, full, key: `${botId}\0${detail}`.toLowerCase() };
  });
  return rows.map(({ pin, detail, full, key }) => {
    const repeated = rows.filter((row) => row.key === key).length > 1;
    return { pin, detail: repeated ? full : detail };
  });
};
