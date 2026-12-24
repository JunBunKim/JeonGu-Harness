import type {
  WorkflowListByTagResult,
  WorkflowQuestion,
  WorkflowRolloverMarker,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";

export const roomTagForWorkspace = (workspaceRoot: string) => `room:${normPath(workspaceRoot)}`;

export type ProjectBotLens = "room" | "needs-you" | "board";
export const parseProjectBotLens = (raw: unknown): ProjectBotLens =>
  raw === "needs-you" || raw === "board" ? raw : "room";
export const roomQuestionTitle = (q: WorkflowQuestion) => {
  const t = (q.request as { readonly title?: unknown } | null)?.title;
  return typeof t === "string" && t.trim() ? t.trim() : q.name;
};

export function mergeTaggedPages(
  pages: ReadonlyArray<WorkflowListByTagResult>,
  through?: string,
): WorkflowListByTagResult | null {
  const last = pages.at(-1);
  if (!last) return null;
  if (pages.length === 1 && !through) return last;
  let nextCursor = last.nextCursor;
  const runsById = new Map<string, { readonly run: WorkflowRun; readonly idx: number }>();
  for (const [idx, page] of pages.entries()) {
    for (const run of page.runs) {
      const prev = runsById.get(run.runId);
      if (!prev || newer(run, prev.run)) runsById.set(run.runId, { run, idx });
      // A repaired page may extend past the requested history. Leave that tail for the next click.
      if (run.runId === through && through !== last.runs.at(-1)?.runId) {
        nextCursor = through;
        break;
      }
    }
  }
  const qByKey = new Map<string, WorkflowQuestion>();
  const rolloversByKey = new Map<string, WorkflowRolloverMarker>();
  for (const [idx, page] of pages.entries()) {
    for (const q of page.questions) {
      const owner = runsById.get(q.runId);
      if (owner?.idx !== idx || owner.run.endedAt !== null) continue;
      qByKey.set(`${q.runId}:${q.name}:${q.askedAt}`, q);
    }
    for (const m of page.rollovers ?? []) {
      if (runsById.has(m.runId)) rolloversByKey.set(`${m.threadId}:${m.epoch}`, m);
    }
  }
  return {
    runs: [...runsById.values()].map((e) => e.run),
    questions: [...qByKey.values()],
    rollovers: [...rolloversByKey.values()],
    nextCursor,
  };
}

export type MergeRoomRunsOptions = {
  readonly retiredLiveIds?: ReadonlySet<string> | undefined;
  readonly authoritative?: ReadonlyMap<string, WorkflowRunDetail> | undefined;
};

const tsMs = (iso: string | null | undefined) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? -Infinity : ms;
};
const runAt = (r: WorkflowRun) => Math.max(tsMs(r.updatedAt), tsMs(r.endedAt));
const freshAt = (r: WorkflowRun, qs: ReadonlyArray<WorkflowQuestion>) =>
  Math.max(runAt(r), ...qs.map((q) => tsMs(q.askedAt)));
const byText = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const byTime = (a: string, b: string) => tsMs(a) - tsMs(b) || byText(a, b);
const newer = (a: WorkflowRun, b: WorkflowRun) => {
  const [ra, rb] = [runAt(a), runAt(b)];
  return ra === rb ? a.endedAt !== null && b.endedAt === null : ra > rb;
};
const withProgress = ({ run, steps }: WorkflowRunDetail): WorkflowRun => {
  if (run.progress) return run;
  // WorkflowStore.steps returns ascending start time, then rowid.
  const work = steps.filter((s) => s.kind !== "queue");
  const step = work.findLast((s) => s.status === "running") ?? work.at(-1);
  if (!step) return run;
  const { name, kind, status, startedAt } = step;
  const done = work.filter((s) => s.status === "completed").length;
  const failed = work.filter((s) => s.status === "failed").length;
  return { ...run, progress: { done, failed, step: { name, kind, status, startedAt } } };
};
const groupQs = (qs: ReadonlyArray<WorkflowQuestion> | undefined) => {
  const m = new Map<string, WorkflowQuestion[]>();
  for (const q of qs ?? []) m.set(q.runId, [...(m.get(q.runId) ?? []), q]);
  return m;
};

export const mergeRoomRunsWithLive = (
  page: WorkflowListByTagResult | null,
  live: WorkflowRunsSnapshot | null,
  workspaceRoot: string,
  { retiredLiveIds, authoritative }: MergeRoomRunsOptions = {},
) => {
  const target = normPath(workspaceRoot);
  const inRoom = (r: WorkflowRun) =>
    (r.tags ?? []).some((t) => t.startsWith("room:") && normPath(t.slice(5)) === target);
  const [pRuns, lRuns] = [new Map<string, WorkflowRun>(), new Map<string, WorkflowRun>()];
  for (const r of page?.runs ?? []) pRuns.set(r.runId, r);
  let liveAt = -Infinity;
  for (const r of live?.runs ?? []) {
    liveAt = Math.max(liveAt, runAt(r));
    if (inRoom(r)) lRuns.set(r.runId, r);
  }
  for (const q of live?.questions ?? []) liveAt = Math.max(liveAt, tsMs(q.askedAt));
  const [pQs, lQs] = [groupQs(page?.questions), groupQs(live?.questions)];
  const runs: WorkflowRun[] = [];
  const qByKey = new Map<string, WorkflowQuestion>();
  const staleRunIds: string[] = [];
  const put = (r: WorkflowRun, qs: ReadonlyArray<WorkflowQuestion>) => {
    runs.push(r);
    for (const q of qs) qByKey.set(`${q.runId}:${q.name}:${q.askedAt}`, q);
  };
  const allIds = new Set([...pRuns.keys(), ...lRuns.keys(), ...(authoritative?.keys() ?? [])]);
  const liveHasData = Boolean(live && (live.runs.length > 0 || live.questions.length > 0));
  for (const id of allIds) {
    const [pg, lv, ad] = [pRuns.get(id), lRuns.get(id), authoritative?.get(id)];
    // Answering can leave updatedAt unchanged. On ties prefer live, then detail, then page.
    const auth = ad && (pg ? !newer(pg, ad.run) : inRoom(ad.run)) ? ad : null;
    const candidate = auth?.run ?? pg;
    if (lv && (!candidate || !newer(candidate, lv))) {
      put(lv, lQs.get(id) ?? []);
    } else if (candidate) {
      const rec = auth ? withProgress(auth) : candidate;
      const qs = auth?.questions ?? (auth && rec.endedAt !== null ? [] : (pQs.get(id) ?? []));
      if (lv || live === null || rec.endedAt !== null) {
        put(rec, qs);
        continue;
      }
      const retired = !auth && (retiredLiveIds?.has(id) ?? false);
      const freshPage = !auth && !retired && liveHasData && freshAt(rec, qs) > liveAt;
      const runGone = rec.status === "paused" && ((live.unlisted?.runs ?? 0) === 0 || retired);
      const qGone = qs.length > 0 && ((live.unlisted?.questions ?? 0) === 0 || retired);
      // The watch caps by start time. An older run can close without advancing any listed timestamp.
      const newlyStarted = freshPage && tsMs(rec.startedAt) > liveAt;
      if (!newlyStarted && (retired || runGone || qGone)) staleRunIds.push(id);
      if (freshPage || (!runGone && !qGone)) put(rec, qs);
      else if (!runGone && rec.status === "paused") put(rec, []);
    }
  }
  return {
    runs: runs.toSorted((a, b) => byTime(b.startedAt, a.startedAt) || byText(a.runId, b.runId)),
    questions: [...qByKey.values()].toSorted(
      (a, b) => byTime(a.askedAt, b.askedAt) || byText(a.runId, b.runId) || byText(a.name, b.name),
    ),
    rollovers: page?.rollovers ?? [],
    staleRunIds,
  };
};

export type RoomTimelineItem = { readonly key: string; readonly at: string } & (
  | { readonly kind: "run"; readonly run: WorkflowRun }
  | { readonly kind: "rollover"; readonly marker: WorkflowRolloverMarker }
);

export const buildRoomTimeline = (
  runs: ReadonlyArray<WorkflowRun>,
  rollovers: ReadonlyArray<WorkflowRolloverMarker>,
  seenRolloverKeys?: ReadonlySet<string>,
): RoomTimelineItem[] => {
  const items: RoomTimelineItem[] = runs.map((run) => ({
    kind: "run",
    key: `run:${run.runId}`,
    at: run.startedAt,
    run,
  }));
  const seen = new Set(seenRolloverKeys);
  for (const marker of rollovers) {
    const key = `rollover:${marker.threadId}:${marker.epoch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind: "rollover", key, at: marker.createdAt, marker });
  }
  return items.toSorted(
    (a, b) =>
      byTime(b.at, a.at) ||
      (a.kind === b.kind ? byText(a.key, b.key) : a.kind === "rollover" ? -1 : 1),
  );
};

export const summarizeRoomHolds = (
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
) => {
  const pausedRuns = runs.filter((r) => r.status === "paused" && r.endedAt === null);
  const firstActionRunId = questions[0]?.runId ?? pausedRuns[0]?.runId ?? null;
  const holdText = [
    questions.length ? `${questions.length} waiting on you` : "",
    pausedRuns.length ? `${pausedRuns.length} paused` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { waitingCount: questions.length, pausedRuns, firstActionRunId, holdText };
};

export const partitionRoomBoardColumns = (
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
): ReadonlyArray<readonly [string, ReadonlyArray<WorkflowRun>]> => {
  const qIds = new Set(questions.map((q) => q.runId));
  const isNeeds = (r: WorkflowRun) =>
    r.endedAt === null && (qIds.has(r.runId) || r.status === "paused");
  return [
    ["Needs You", runs.filter(isNeeds)],
    ["Working", runs.filter((r) => r.endedAt === null && !isNeeds(r))],
    ["Ended", runs.filter((r) => r.endedAt !== null)],
  ];
};

export function partitionProjectBoardColumns(
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
) {
  const qIds = new Set(questions.map((q) => q.runId));
  const working: WorkflowRun[] = [];
  const needsYou: WorkflowRun[] = [];
  const held: WorkflowRun[] = [];
  const ended: WorkflowRun[] = [];
  for (const run of runs) {
    if (run.endedAt !== null) ended.push(run);
    else if (qIds.has(run.runId)) needsYou.push(run);
    else if (run.status === "paused") held.push(run);
    else working.push(run);
  }
  return {
    columns: [
      ["Working", working],
      ["Needs You", needsYou],
      ["Held", held],
    ] as const,
    ended,
  };
}
