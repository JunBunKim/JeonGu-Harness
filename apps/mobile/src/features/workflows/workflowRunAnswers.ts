import * as Connection from "@t3tools/client-runtime/connection";
import * as Runtime from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import * as Workflows from "@t3tools/client-runtime/workflows";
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

/** `for` is the choice that needs it, as shown. */
type QuestionReason = { readonly for: string; readonly text: string };
interface Attempt {
  readonly key: string;
  /** The choice as shown, which can read differently from the value sent. */
  readonly label: string;
  readonly draft: QuestionReason | null;
  readonly notice?: "still_open" | "revision_changed" | undefined;
  readonly input: WorkflowAnswerInput;
  readonly outcome: Exclude<Workflows.WorkflowAnswerOutcome, "recorded">;
}

export interface WorkflowAnswerNote {
  readonly title: string;
  readonly draft: QuestionReason | null;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly sending: string | null;
  readonly checking?: boolean;
  readonly closed: boolean;
}

export const workflowAnswerKey = (q: WorkflowOpenQuestion) =>
  JSON.stringify([
    q.name,
    q.askingId ?? null,
    q.askingId === undefined ? q.askedAt : null,
    Workflows.readWorkflowQuestion(q).revisionHash,
  ]);

/** Not sent: the choice or question is closed, another answer is out, or the last just landed. */
const blocked = { outcome: "blocked" } as const;

const emptyNotes: ReadonlyMap<string, WorkflowAnswerNote> = new Map();
const notesFamily = Atom.family((_scope: string) => Atom.make(emptyNotes).pipe(Atom.keepAlive));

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
  /** From workflowAnswerRegistration, independent of the transport's reconnect counter. */
  readonly registration: number | null;
  readonly permitted: boolean;
  readonly blocked: boolean;
}

export function workflowAnswerAccess(read: (get: Atom.AtomContext) => WorkflowAnswerClient) {
  return Atom.make((get): Access | null => {
    const { raw, entry, target, registration, permitted, blocked, transport } = read(get);
    if (blocked || !entry?.enabled || registration == null) return null;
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

export function workflowRunAnswers(
  environmentId: EnvironmentId,
  runId: string,
  accessAtom: Atom.Atom<Access | null>,
  newId: () => string,
  send: (
    registry: AtomRegistry.AtomRegistry,
    input: WorkflowAnswerInput,
  ) => Promise<Runtime.AtomCommandResult<WorkflowAnswerResult, unknown>>,
  readRun: (
    registry: AtomRegistry.AtomRegistry,
  ) => Promise<Runtime.AtomCommandResult<WorkflowRunDetail, unknown>>,
  refresh?: (registry: AtomRegistry.AtomRegistry) => void,
) {
  const guard = Workflows.createWorkflowAnswerGuard();
  const shown = (open: ReadonlyArray<WorkflowOpenQuestion>) =>
    guard.shown((key) => open.some((q) => workflowAnswerKey(q) === key));
  return Atom.make((get) => {
    const registry = get.registry;
    const access = get(accessAtom);
    const owner = access?.owner;
    const scope = JSON.stringify([environmentId, owner, runId]);
    const atom = owner === undefined ? null : notesFamily(scope);
    const current = () => {
      const latest = registry.get(accessAtom);
      return latest?.owner === owner ? latest : null;
    };
    const read = (q: WorkflowOpenQuestion): WorkflowAnswerNote =>
      (atom && registry.get(atom).get(workflowAnswerKey(q))) ?? {
        title: Workflows.readWorkflowQuestion(q).title,
        draft: null,
        attempts: [],
        sending: null,
        closed: false,
      };
    const save = (key: string, note: WorkflowAnswerNote) =>
      atom && registry.update(atom, (all) => new Map(all).set(key, note));
    const edit = (q: WorkflowOpenQuestion, draft: QuestionReason) => {
      const note = read(q);
      if (!note.closed && current()?.canEdit) save(workflowAnswerKey(q), { ...note, draft });
    };
    const submit = async (q: WorkflowOpenQuestion, choice: Workflows.WorkflowQuestionChoice) => {
      if (choice.disabledReason) return blocked;
      const note = read(q);
      const key = workflowAnswerKey(q);
      if (note.checking || note.sending !== null || note.closed) return blocked;
      if (!access?.canAnswer || !current()?.canAnswer || !guard.accepts(key)) return blocked;
      const reason = note.draft?.text.trim() ?? "";
      const label = choice.label ?? choice.value;
      if (choice.requireReason && !reason) {
        edit(q, { for: label, text: note.draft?.text ?? "" });
        return;
      }
      const retry = note.attempts.find(
        ({ input }) => input.choice === choice.value && (input.reason ?? "") === reason,
      );
      const answer = { choice: choice.value, reason };
      const input = Workflows.workflowAnswerInput(q, answer, retry?.input ?? null, newId);
      save(key, { ...note, sending: choice.value });
      guard.sent(key);
      const result = await send(registry, input);
      guard.replied(key);
      const told = Workflows.workflowAnswerOutcome(result);
      // A refused retry says nothing about whether the first send reached the server.
      const outcome = told === "failed" && retry?.outcome === "unconfirmed" ? "unconfirmed" : told;
      settle(read(q), { key, label, input, draft: note.draft }, retry, outcome);
      if (outcome !== "recorded") refresh?.(registry);
      if (outcome !== "recorded" && current()) return { result, outcome };
    };
    const settle = (
      latest: WorkflowAnswerNote,
      attempt: Omit<Attempt, "outcome">,
      retry: Attempt | undefined,
      outcome: Workflows.WorkflowAnswerOutcome,
    ) => {
      const others = latest.attempts.filter((attempt) => attempt !== retry);
      const recorded = outcome === "recorded";
      save(attempt.key, {
        ...latest,
        sending: null,
        checking: false,
        closed: attempt.notice
          ? attempt.notice === "revision_changed"
          : latest.closed || recorded || outcome === "not_open",
        draft: recorded && latest.draft === attempt.draft ? null : latest.draft,
        attempts: recorded
          ? others
              .filter(({ input }) => input.reason !== undefined)
              .map((other) => ({ ...other, notice: undefined, outcome: "not_open" }))
          : [...others, { ...attempt, outcome }],
      });
    };
    const retryConfirmation = async (attempt: Attempt) => {
      const { key, input } = attempt;
      const transport = current()?.transport;
      const valid = () => {
        const note = atom && registry.get(atom).get(key);
        const active = current();
        if (!transport || !active?.canAnswer || active.transport !== transport) return null;
        if (attempt.outcome !== "unconfirmed" || input.submission === undefined) return null;
        return note?.sending === null && note.attempts.includes(attempt) ? note : null;
      };
      const note = valid();
      if (!note || note.checking) return;
      save(key, { ...note, checking: true });
      try {
        const check = Workflows.inspectWorkflowRetryRead(input, await readRun(registry));
        if (!valid()) return;
        const told =
          check.kind === "safe_to_retry"
            ? Workflows.workflowAnswerOutcome(await send(registry, input))
            : "unconfirmed";
        const latest = valid();
        if (!latest) return;
        const notice =
          check.kind === "still_open" || check.kind === "revision_changed" ? check.kind : undefined;
        const outcome = told === "failed" ? "unconfirmed" : told;
        settle(latest, { ...attempt, notice }, attempt, outcome);
        return check;
      } finally {
        const latest = atom && registry.get(atom).get(key);
        if (latest?.checking) save(key, { ...latest, checking: false });
        refresh?.(registry);
      }
    };
    return {
      notes: atom ? get(atom) : emptyNotes,
      canAnswer: access?.canAnswer ?? false,
      canEdit: access?.canEdit ?? false,
      edit,
      submit,
      shown,
      retryConfirmation,
      sessionId: access?.sessionId ?? null,
      scope,
    };
  });
}
