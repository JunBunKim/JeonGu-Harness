import * as Connection from "@t3tools/client-runtime/connection";
import * as Runtime from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import * as Workflows from "@t3tools/client-runtime/workflows";
import type {
  AuthSessionState,
  EnvironmentId,
  WorkflowAnswerInput,
  WorkflowAnswerResult,
  WorkflowOpenQuestion,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

type QuestionReason = { readonly for: string; readonly text: string };
interface Attempt {
  readonly input: WorkflowAnswerInput;
  readonly outcome: Exclude<Workflows.WorkflowAnswerOutcome, "recorded">;
}

export interface WorkflowAnswerNote {
  readonly title: string;
  readonly draft: QuestionReason | null;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly sending: string | null;
  readonly closed: boolean;
}

export const workflowAnswerKey = (q: WorkflowOpenQuestion) =>
  JSON.stringify([
    q.name,
    q.askingId ?? null,
    q.askingId === undefined ? q.askedAt : null,
    Workflows.readWorkflowQuestion(q).revisionHash,
  ]);

const emptyNotes: ReadonlyMap<string, WorkflowAnswerNote> = new Map();
const notesFamily = Atom.family((_scope: string) => Atom.make(emptyNotes).pipe(Atom.keepAlive));

interface Access {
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
    const { raw, entry, target, registration, permitted, blocked } = read(get);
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
    if (!target || raw.waiting || raw._tag !== "Success") {
      return last?.owner === owner ? { ...last, canAnswer: false } : null;
    }
    return { owner, route, sessionId, canAnswer: permitted, canEdit: permitted };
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
) {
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
    const save = (q: WorkflowOpenQuestion, note: WorkflowAnswerNote) =>
      atom && registry.update(atom, (all) => new Map(all).set(workflowAnswerKey(q), note));
    const edit = (q: WorkflowOpenQuestion, draft: QuestionReason) => {
      const note = read(q);
      if (!note.closed && current()?.canEdit) save(q, { ...note, draft });
    };
    const submit = async (q: WorkflowOpenQuestion, choice: Workflows.WorkflowQuestionChoice) => {
      const note = read(q);
      if (note.sending !== null || note.closed || !access?.canAnswer || !current()?.canAnswer)
        return;
      const reason = note.draft?.text.trim() ?? "";
      if (choice.requireReason && !reason) {
        edit(q, { for: choice.value, text: note.draft?.text ?? "" });
        return;
      }
      const retry = note.attempts.find(
        ({ input }) => input.choice === choice.value && (input.reason ?? "") === reason,
      );
      const answer = { choice: choice.value, reason };
      const input = Workflows.workflowAnswerInput(q, answer, retry?.input ?? null, newId);
      save(q, { ...note, sending: choice.value });
      const result = await send(registry, input);
      const told = Workflows.workflowAnswerOutcome(result);
      // A refused retry says nothing about whether the first send reached the server.
      const outcome = told === "failed" && retry?.outcome === "unconfirmed" ? "unconfirmed" : told;
      const latest = read(q);
      const others = latest.attempts.filter((attempt) => attempt !== retry);
      const recorded = outcome === "recorded";
      save(q, {
        ...latest,
        sending: null,
        closed: recorded || outcome === "not_open",
        draft: recorded && latest.draft === note.draft ? null : latest.draft,
        attempts: recorded
          ? others
              .filter(({ input }) => input.reason !== undefined)
              .map((attempt) => ({ ...attempt, outcome: "not_open" }))
          : [...others, { input, outcome }],
      });
      if (!recorded && current()) return { result, outcome };
    };
    return {
      notes: atom ? get(atom) : emptyNotes,
      canAnswer: access?.canAnswer ?? false,
      canEdit: access?.canEdit ?? false,
      edit,
      submit,
      sessionId: access?.sessionId ?? null,
      scope,
    };
  });
}
