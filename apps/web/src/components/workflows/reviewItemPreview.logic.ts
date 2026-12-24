import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowReviewMark } from "@t3tools/contracts/workflow";
import type { WorkflowInboxRow } from "./workflowInbox.logic";

const SEC_RE = /^(\d+(?:\.\d+)?)s?$/i;
const TC_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?)|(\.\d+))?$/;
const nonNeg = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

export function parseReviewMarkSeconds(m: Pick<WorkflowReviewMark, "at" | "frame">): number | null {
  const raw = m.at?.trim();
  const sec = raw ? SEC_RE.exec(raw) : null;
  if (sec) return nonNeg(Number(sec[1]));
  const tc = raw ? TC_RE.exec(raw) : null;
  if (!tc) return null;
  const base = Number(tc[1]) * 60 + Number(tc[2]);
  return nonNeg(tc[3] !== undefined ? base * 60 + Number(tc[3]) : base + Number(tc[4] ?? 0));
}

export const formatReviewMarkLocation = (m: Pick<WorkflowReviewMark, "at" | "frame">) =>
  m.at?.trim() || (m.frame !== undefined && nonNeg(m.frame) !== null ? `f${m.frame}` : null);

export const workflowSnoozeKey = (envId: EnvironmentId, draftKey: string) => `${envId}:${draftKey}`;
export const isWorkflowRowSnoozed = (
  sn: Readonly<Record<string, string>>,
  envId: EnvironmentId,
  dk: string | null | undefined,
) => Boolean(dk && Object.hasOwn(sn, `${envId}:${dk}`));
export const partitionSnoozedInboxRows = (
  open: ReadonlyArray<WorkflowInboxRow>,
  sn: Readonly<Record<string, string>>,
  envId: EnvironmentId,
) => {
  const [active, snoozedRows]: [WorkflowInboxRow[], WorkflowInboxRow[]] = [[], []];
  for (const r of open)
    (isWorkflowRowSnoozed(sn, envId, r.ask?.draftKey) ? snoozedRows : active).push(r);
  return { active, snoozedRows };
};
export const unlistedSnoozedRuns = (
  sn: Readonly<Record<string, string>>,
  envId: EnvironmentId,
  listed: ReadonlySet<string>,
) => {
  const byRun = new Map<string, number>();
  const pfx = `${envId}:`;
  for (const k of Object.keys(sn)) {
    if (!k.startsWith(pfx)) continue;
    const id = k.slice(pfx.length).split(":", 1)[0] ?? "";
    if (id && !listed.has(id)) byRun.set(id, (byRun.get(id) ?? 0) + 1);
  }
  return [...byRun].map(([runId, count]) => ({ runId, count }));
};
export const withWorkflowQuestionSnooze = (
  cur: Readonly<Record<string, string>>,
  key: string,
  snoozed: boolean,
  nowIso = new Date().toISOString(),
): Record<string, string> =>
  snoozed
    ? { ...cur, [key]: nowIso }
    : Object.fromEntries(Object.entries(cur).filter(([k]) => k !== key));
export const withoutRunSnoozes = (
  cur: Readonly<Record<string, string>>,
  envId: EnvironmentId,
  runId: string,
): Record<string, string> =>
  Object.fromEntries(Object.entries(cur).filter(([k]) => !k.startsWith(`${envId}:${runId}:`)));
export const workflowRestoredRunKey = (envId: EnvironmentId, runId: string) => `${envId}:${runId}`;
export const restoredWorkflowRunIds = (
  rm: Readonly<Record<string, string>>,
  envId: EnvironmentId,
) => {
  const pfx = `${envId}:`;
  return Object.keys(rm).flatMap((k) => (k.startsWith(pfx) ? [k.slice(pfx.length)] : []));
};
export const withRestoredWorkflowRun = (
  cur: Readonly<Record<string, string>>,
  key: string,
  restored: boolean,
  nowIso = new Date().toISOString(),
): Record<string, string> =>
  restored
    ? Object.hasOwn(cur, key)
      ? (cur as Record<string, string>)
      : { ...cur, [key]: nowIso }
    : Object.hasOwn(cur, key)
      ? Object.fromEntries(Object.entries(cur).filter(([k]) => k !== key))
      : (cur as Record<string, string>);
