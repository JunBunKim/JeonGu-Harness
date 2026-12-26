import * as Connection from "@t3tools/client-runtime/connection";
import * as Runtime from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import * as Workflow from "@t3tools/client-runtime/workflows";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowAnswerInput,
  WorkflowAnswerResult,
  WorkflowOpenQuestion,
  WorkflowRunDetail,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

type Question = WorkflowOpenQuestion;
export type Draft = { readonly for: string; readonly text: string };
export interface HeldAnswer {
  readonly question: Question;
  readonly input: WorkflowAnswerInput;
  readonly draft: Draft | null;
  readonly outcome: Exclude<Workflow.WorkflowAnswerOutcome, "recorded">;
  readonly notice?: "still_open" | "revision_changed";
}
export const canRetry = (held: HeldAnswer) =>
  held.outcome === "unconfirmed" && held.input.submission !== undefined;

export interface Note {
  readonly question: Question;
  readonly draft: Draft | null;
  readonly held: readonly HeldAnswer[];
  readonly busy: boolean;
  readonly checking: boolean;
  readonly closed: boolean;
}

export function questionKey(q: Question) {
  const { runId, name, askingId, askedAt } = q;
  const { revisionHash } = Workflow.readWorkflowQuestion(q);
  return JSON.stringify([runId, name, askingId ?? [askedAt], revisionHash]);
}

const choiceOf = (q: Question, value: string) =>
  Workflow.readWorkflowQuestion(q).choices.find((choice) => choice.value === value);

/** What the person saw on the button for an answer, which the server knows by its value. */
export const choiceLabel = (q: Question, value: string) => choiceOf(q, value)?.label ?? value;

export function unsentText({ draft, held }: Note) {
  const text = draft?.text.trim();
  return text && !held.some(({ input }) => input.reason === text) ? text : null;
}

type Notes = ReadonlyMap<string, Note>;
const emptyNotes: Notes = new Map();
const notesFamily = Atom.family((_scope: string) => Atom.make(emptyNotes).pipe(Atom.keepAlive));

type Questions = readonly Question[];
export function closedNotes(notes: Notes, runId: string, open: Questions, hidden: readonly Note[]) {
  const keys = new Set(open.map(questionKey));
  const closed: Note[] = [];
  for (const [key, note] of notes) {
    if (note.question.runId !== runId || keys.has(key)) continue;
    if (note.held.length || unsentText(note)) closed.push(note);
  }
  const snapshot = new Set(hidden);
  const collapsed = closed.length > 0 && closed.every((n) => snapshot.has(n));
  return { closed, collapsed };
}

interface Access {
  readonly transport: object | null;
  readonly owner: string;
  readonly sessionId: string | null;
  readonly route: string;
  readonly canAnswer: boolean;
  readonly canEdit: boolean;
}

// The registry keeps the supervisor through renames, learned routes and reconnects.
// Re-pairing or signing back in creates a new one, even for identical relay targets.
const registrations = new WeakMap<object, number>();
let nextRegistration = 0;
export const workflowAnswerRegistration = (id: EnvironmentId) =>
  Runtime.followStreamInEnvironment(
    id,
    Stream.fromEffect(Connection.EnvironmentSupervisor.EnvironmentSupervisor).pipe(
      Stream.map((supervisor) => {
        const key = registrations.get(supervisor) ?? ++nextRegistration;
        registrations.set(supervisor, key);
        return key;
      }),
    ),
    { onRemoved: Stream.make(null) },
  );

export interface WorkflowAnswerClient {
  readonly transport: object | null;
  readonly raw: AsyncResult.AsyncResult<AuthSessionState, unknown>;
  readonly entry: Connection.ConnectionCatalogEntry | undefined;
  readonly target: Connection.ConnectionTarget | undefined;
  readonly registration: number | null;
  readonly permitted: boolean;
  readonly blocked: boolean;
}

export function workflowAnswerAccess(read: (get: Atom.AtomContext) => WorkflowAnswerClient) {
  return Atom.make((get): Access | null => {
    const { raw, entry, target, registration, permitted, blocked, transport } = read(get);
    if (blocked || !entry?.enabled || entry.unsupportedReason !== undefined || registration == null)
      return null;
    if (sessionDeniesScope(raw, "orchestration:operate")) return null;
    const last = Option.getOrNull(get.self<Access | null>());
    const session = AsyncResult.getOrElse(raw, () => null);
    if (session && !session.authenticated) return null;
    const sessionId = session ? (session.sessionId ?? null) : (last?.sessionId ?? null);
    // A dropped learned address can still be live. Only direct ones embed a credential ID.
    const id = target
      ? Connection.credentialConnectionId(Connection.connectionRouteId(target))
      : last?.route;
    const route = id?.startsWith("learned:") ? "relay" : id;
    const routes = Connection.connectionRoutes(entry);
    if (!route || !routes.some((r) => Connection.connectionRouteId(r.target) === route)) {
      return null;
    }
    const owner = JSON.stringify([registration, route, sessionId]);
    if (!target || !transport || raw.waiting || raw._tag !== "Success") {
      return last?.owner === owner ? { ...last, transport: null, canAnswer: false } : null;
    }
    return { owner, route, sessionId, transport, canAnswer: permitted, canEdit: permitted };
  });
}

/** The answer was not sent: another is, the question is closed, or the last answer just landed. */
const blocked = { outcome: "blocked" } as const;
const idle = { busy: false, checking: false };
const blank = { ...idle, draft: null, held: [], closed: false };
type Registry = AtomRegistry.AtomRegistry;
type Reply<T> = Promise<Runtime.AtomCommandResult<T, unknown>>;
export function workflowRunAnswers(
  environmentId: EnvironmentId,
  runId: string,
  accessAtom: Atom.Atom<Access | null>,
  newId: () => string,
  send: (registry: Registry, input: WorkflowAnswerInput) => Reply<WorkflowAnswerResult>,
  readRun: (registry: Registry) => Reply<WorkflowRunDetail>,
  refresh?: (registry: Registry) => void,
) {
  const guard = Workflow.createWorkflowAnswerGuard();
  const shown = (open: Questions) => guard.shown((key) => open.some((q) => questionKey(q) === key));
  return Atom.make((get) => {
    const { registry } = get;
    const access = get(accessAtom);
    const owner = access?.owner;
    const scope = JSON.stringify([environmentId, owner, runId]);
    const atom = owner === undefined ? null : notesFamily(scope);
    const current = () => {
      const latest = registry.get(accessAtom);
      return latest?.owner === owner ? latest : null;
    };
    const active = () => {
      const latest = current();
      return access?.canAnswer && latest?.canAnswer && latest.transport === access.transport;
    };
    const read = (question: Question): Note =>
      (atom && registry.get(atom).get(questionKey(question))) ?? { ...blank, question };
    const save = (note: Note) =>
      atom && registry.update(atom, (all) => new Map(all).set(questionKey(note.question), note));
    const writeDraft = (q: Question, draft: Draft) => {
      const note = read(q);
      if (q.runId === runId && !note.closed && current()?.canEdit) save({ ...note, draft });
    };
    const submit = async (question: Question, answer: string | HeldAnswer) => {
      const note = read(question);
      const key = questionKey(question);
      if (question.runId !== runId || note.busy || note.checking || !active()) return blocked;
      const retry = typeof answer !== "string";
      if (retry && (!canRetry(answer) || !note.held.includes(answer))) return blocked;
      if (!retry && (note.closed || !guard.accepts(key))) return blocked;
      if (!retry && choiceOf(question, answer)?.disabledReason) return blocked;
      const draft = retry ? answer.draft : note.draft;
      const reason = draft?.text.trim() ?? "";
      const choice = retry ? answer.input.choice : answer;
      const previous = retry
        ? answer
        : note.held.find(({ input }) => input.choice === choice && (input.reason ?? "") === reason);
      const selection = { choice, reason };
      const input = retry
        ? answer.input
        : Workflow.workflowAnswerInput(question, selection, previous?.input ?? null, newId);
      save({ ...note, busy: !retry, checking: retry });
      try {
        if (retry) {
          const check = Workflow.inspectWorkflowRetryRead(input, await readRun(registry));
          if (!active()) return;
          if (check.kind !== "safe_to_retry") {
            const notice = check.kind === "uncertain" ? undefined : check.kind;
            const held = note.held.map((item) => (item === answer ? { ...item, notice } : item));
            const closed = notice ? notice === "revision_changed" : note.closed;
            save({ ...read(question), held, closed, ...idle });
            return check;
          }
        }
        if (!retry) guard.sent(key);
        const result = await send(registry, input);
        if (!retry) guard.replied(key);
        const told = active() ? Workflow.workflowAnswerOutcome(result) : "unconfirmed";
        const outcome =
          told === "failed" && previous?.outcome === "unconfirmed" ? "unconfirmed" : told;
        const latest = read(question);
        const others = latest.held.filter((item) => item !== previous);
        const matches =
          latest.draft === draft || latest.draft?.text.trim() === (input.reason ?? "");
        const recorded = outcome === "recorded";
        save({
          ...latest,
          ...idle,
          closed: latest.closed || recorded || outcome === "not_open",
          draft: recorded && matches ? null : latest.draft,
          held: recorded
            ? others
                .filter((item) => item.input.reason !== undefined)
                .map((item) => ({ ...item, outcome: "not_open", notice: undefined }))
            : [...others, { question, input, draft, outcome }],
        });
        if (active()) return { result, outcome };
      } finally {
        const latest = read(question);
        if (latest.checking || latest.busy) save({ ...latest, ...idle });
        refresh?.(registry);
      }
    };
    const sendAnswer = async (q: Question, choice: string) => {
      const sent = await submit(q, choice);
      return sent && "outcome" in sent ? sent : undefined;
    };
    const accepts = (q: Question) => guard.accepts(questionKey(q));
    const retryConfirmation = (attempt: HeldAnswer) => submit(attempt.question, attempt);
    const notes = atom ? get(atom) : emptyNotes;
    const canAnswer = access?.canAnswer ?? false;
    const canEdit = access?.canEdit ?? false;
    const actions = { writeDraft, accepts, sendAnswer, shown, retryConfirmation };
    return { scope, notes, canAnswer, canEdit, ...actions };
  });
}
