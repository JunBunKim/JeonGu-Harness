import {
  readWorkflowQuestion,
  type WorkflowRunNode,
  workflowAnswerInput,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
  type WorkflowQuestionChoice,
  type WorkflowQuestionView,
} from "@t3tools/client-runtime/workflows";
import {
  workflowQuestionKey,
  type WorkflowAnswerInput,
  type WorkflowOpenQuestion,
  type WorkflowRun,
  type WorkflowRunSubject,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { foldSearchText } from "@t3tools/shared/path";
import { parseUrl } from "@t3tools/shared/url";

/** A question open on a run: what a row is decided by. */
export interface WorkflowInboxAsk {
  /** The queue row, even when the question is asked again. */
  readonly key: string;
  /** This asking as saved snoozes name it (`runId:name:askedAt`). */
  readonly draftKey: string;
  /** Revisions can share a Retarget action. Older peers identify only the question. */
  readonly retargetKey: string;
  /** This asking at this revision, which its note and the answers sent for it are kept under. */
  readonly askingKey: string;
  readonly question: WorkflowOpenQuestion;
  readonly view: WorkflowQuestionView;
  /** The question's kind, or "" for one asked without one. */
  readonly kind: string;
}

/** What to call a choice on screen. The answer still sends its value. */
export const workflowChoiceLabel = ({ label, value }: WorkflowQuestionChoice) => label ?? value;

/** For a choice's button, which the browser clicks again and again while Enter is held on it. */
export const ignoreHeldEnter = (event: {
  readonly key: string;
  readonly repeat: boolean;
  readonly preventDefault: () => void;
}) => {
  if (event.repeat && event.key === "Enter") event.preventDefault();
};

/** Draft key includes `askedAt` so a re-asked step starts with a clean note. */
export const workflowInboxDraftKey = (question: {
  readonly runId: string;
  readonly name: string;
  readonly askedAt: string;
}) => `${question.runId}:${question.name}:${question.askedAt}`;

export const isRevisionMismatchError = (error: string): boolean =>
  error.includes("REVISION_MISMATCH");

export interface InboxAttempt {
  readonly key: string;
  readonly askingKey: string;
  readonly input: WorkflowAnswerInput;
  /** The choice as it was shown. */
  readonly label: string;
  readonly status:
    | "sending"
    | "checking"
    | "unconfirmed"
    | "not_open"
    | "still_open"
    | "revision_changed";
}

export function prepareInboxAnswer(
  ask: WorkflowInboxAsk,
  choice: WorkflowQuestionChoice,
  reason: string,
  attempts: ReadonlyMap<string, InboxAttempt>,
  newId: () => string,
): InboxAttempt {
  const { askingKey, question } = ask;
  const previous = [...attempts.values()].find(
    (a) =>
      a.askingKey === askingKey &&
      a.input.choice === choice.value &&
      (a.input.reason ?? "") === reason.trim(),
  );
  const answer = { choice: choice.value, reason };
  const input = workflowAnswerInput(question, answer, previous?.input ?? null, newId);
  return {
    key: previous?.key ?? input.submission?.submissionId ?? newId(),
    askingKey,
    input,
    label: workflowChoiceLabel(choice),
    status: "sending",
  };
}

export type InboxDraft = { readonly runId: string; readonly reason: string };

/** Copies only the typed draft note to the latest revision's key when that target has no draft. */
export function retargetWorkflowDraft(
  reasons: ReadonlyMap<string, InboxDraft>,
  sourceDraftKey: string,
  targetDraftKey: string,
): ReadonlyMap<string, InboxDraft> {
  if (sourceDraftKey === targetDraftKey) return reasons;
  const source = reasons.get(sourceDraftKey);
  if (!source?.reason) return reasons;
  const target = reasons.get(targetDraftKey);
  if (target !== undefined && target.reason.trim() !== "") return reasons;
  const next = new Map(reasons);
  next.set(targetDraftKey, source);
  return next;
}

/**
 * A row of the list, in either scope: an open question with its run under Needs you, a whole run
 * under All runs. Either way the same row, decided where it stands when it has an ask.
 */
export interface WorkflowInboxRow {
  readonly key: string;
  /** The run the row is: the one that asks under Needs you, the whole piece of work under All. */
  readonly runId: string;
  readonly run: WorkflowRun | null;
  readonly ask: WorkflowInboxAsk | null;
  readonly item: "issue" | "pr" | "other";
}

export const workflowInboxAsk = (question: WorkflowOpenQuestion): WorkflowInboxAsk => {
  const view = readWorkflowQuestion(question);
  const { runId, name, askedAt, askingId } = question;
  const key = workflowQuestionKey(question);
  return {
    key,
    draftKey: workflowInboxDraftKey(question),
    retargetKey: askingId === undefined ? key : JSON.stringify([key, askedAt, askingId]),
    askingKey: JSON.stringify([runId, name, askedAt, askingId ?? null, view.revisionHash]),
    question,
    view,
    kind: question.kind ?? "",
  };
};

export type WorkflowInboxSort = "oldest" | "newest";

export interface WorkflowInboxFilter {
  readonly text: string;
  /** null for every kind. */
  readonly kind: string | null;
  readonly sort: WorkflowInboxSort;
}

const itemOf = (run: WorkflowRun | null): WorkflowInboxRow["item"] => {
  const subject = run?.subject;
  if (subject === undefined) return "other";
  if (subject.kind === "pullRequest") return "pr";
  if (subject.kind === "issue") return "issue";
  const path = subject.url === null ? "" : (parseUrl(subject.url)?.pathname ?? "");
  if (/\/pulls?\/\d+/.test(path)) return "pr";
  if (/\/issues\/\d+/.test(path)) return "issue";
  return "other";
};

export function workflowInboxRows(snapshot: WorkflowRunsSnapshot): ReadonlyArray<WorkflowInboxRow> {
  const runs = new Map(snapshot.runs.map((run) => [run.runId, run]));
  return snapshot.questions.map((question) => {
    const run = runs.get(question.runId) ?? null;
    const ask = workflowInboxAsk(question);
    return { key: ask.key, runId: question.runId, run, ask, item: itemOf(run) };
  });
}

const firstQuestion = (node: WorkflowRunNode): WorkflowOpenQuestion | undefined => {
  const own = node.questions[0];
  if (own !== undefined) return own;
  for (const child of node.children) {
    const question = firstQuestion(child);
    if (question !== undefined) return question;
  }
  return undefined;
};

/** All runs as rows: one per piece of work, with the first question open in it, if any. */
export function workflowInboxRunRows(
  nodes: ReadonlyArray<WorkflowRunNode>,
): ReadonlyArray<WorkflowInboxRow> {
  return nodes.map((node) => {
    const question = firstQuestion(node);
    return {
      key: `run:${node.run.runId}`,
      runId: node.run.runId,
      run: node.run,
      ask: question === undefined ? null : workflowInboxAsk(question),
      item: itemOf(node.run),
    };
  });
}

const matchesText = (row: WorkflowInboxRow, text: string) => {
  const words = foldSearchText(text.trim()).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldSearchText(
    [
      row.ask?.view.title ?? "",
      row.run?.title ?? "",
      row.run?.workflow ?? "",
      ...(row.run?.tags ?? []),
    ].join(" "),
  );
  return words.every((word) => haystack.includes(word));
};

/** All runs as shown: in the order given, narrowed by the filter's words. */
export function workflowInboxRunList(
  rows: ReadonlyArray<WorkflowInboxRow>,
  text: string,
): ReadonlyArray<WorkflowInboxRow> {
  return rows.filter((row) => matchesText(row, text));
}

/**
 * The queue as shown: `open` rows plus the rows answered this session, which keep their place so
 * the rows around them do not move when one is resolved.
 */
export function workflowInboxQueue(
  open: ReadonlyArray<WorkflowInboxRow>,
  answered: ReadonlyArray<WorkflowInboxRow>,
  filter: WorkflowInboxFilter,
): ReadonlyArray<WorkflowInboxRow> {
  const askedAt = (row: WorkflowInboxRow | undefined) => row?.ask?.question.askedAt ?? "";
  const byKey = new Map<string, WorkflowInboxRow>();
  for (const row of answered) {
    if (askedAt(row) >= askedAt(byKey.get(row.key))) byKey.set(row.key, row);
  }
  for (const row of open) byKey.set(row.key, row);
  const rows = [...byKey.values()];
  const matches = (row: WorkflowInboxRow) =>
    (filter.kind === null || row.ask?.kind === filter.kind) && matchesText(row, filter.text);
  const direction = filter.sort === "oldest" ? 1 : -1;
  return rows
    .filter(matches)
    .toSorted(
      (left, right) =>
        direction *
          (left.ask?.question.askedAt ?? "").localeCompare(right.ask?.question.askedAt ?? "") ||
        left.key.localeCompare(right.key),
    );
}

/**
 * Where the selection goes once `from` is resolved: the next open row after it in the queue as
 * shown, else the nearest open one before it, else nowhere (the queue is clear).
 */
export function workflowInboxNext(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string,
  isOpen: (key: string) => boolean,
): string | null {
  const at = queue.findIndex((row) => row.key === from);
  if (at === -1) return queue.find((row) => isOpen(row.key))?.key ?? null;
  const after = queue.slice(at + 1).find((row) => isOpen(row.key));
  if (after !== undefined) return after.key;
  return queue.slice(0, at).findLast((row) => isOpen(row.key))?.key ?? null;
}

/** The open row `step` rows away from `from`, skipping answered ones; stays put at either end. */
export function workflowInboxStep(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string | null,
  step: 1 | -1,
  isOpen: (key: string) => boolean,
): string | null {
  const openRows = queue.filter((row) => isOpen(row.key) || row.key === from);
  if (openRows.length === 0) return null;
  const at = from === null ? -1 : openRows.findIndex((row) => row.key === from);
  if (at === -1) return (step === 1 ? openRows[0] : openRows.at(-1))?.key ?? null;
  const next = Math.min(openRows.length - 1, Math.max(0, at + step));
  return openRows[next]?.key ?? null;
}

/** What a question links to: what opens beside the queue, and what only opens on the web. */
export interface WorkflowInboxLinks {
  /** Issues, pull requests and agent threads the app's own views open; the run's subject first. */
  readonly inApp: ReadonlyArray<WorkflowRunSubject>;
  readonly external: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

const opensInApp = (reference: WorkflowRunSubject) =>
  workflowReferenceIssue(reference) !== null ||
  workflowReferencePullRequest(reference) !== null ||
  workflowReferenceThreadId(reference) !== null;

/** The subject, when the app can open it beside the queue: what a moved selection follows. */
export function workflowInboxPrimaryLink(row: WorkflowInboxRow): WorkflowRunSubject | null {
  const subject = row.run?.subject;
  return subject !== undefined && opensInApp(subject) ? subject : null;
}

export function workflowInboxLinks(
  row: WorkflowInboxRow,
  references: ReadonlyArray<WorkflowRunSubject>,
): WorkflowInboxLinks {
  const seen = new Set<string>();
  const all = [...(row.run?.subject === undefined ? [] : [row.run.subject]), ...references].filter(
    (reference) => {
      const key = `${reference.kind}:${reference.key}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  );
  const inApp = all.filter(opensInApp);
  const covered = new Set(
    inApp.flatMap((reference) => (reference.url === null ? [] : [reference.url])),
  );
  const external: Array<{ readonly label: string; readonly url: string }> = [];
  const addExternal = (label: string, url: string) => {
    if (covered.has(url)) return;
    covered.add(url);
    external.push({ label, url });
  };
  for (const reference of all) {
    if (!opensInApp(reference) && reference.url !== null) {
      addExternal(workflowReferenceLabel(reference), reference.url);
    }
  }
  for (const link of row.ask?.view.links ?? []) addExternal(link.label, link.url);
  return { inApp, external };
}
