import * as Connection from "@t3tools/client-runtime/connection";
import { AuthSessionState } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowAnswerInput,
  WorkflowAnswerResult,
  WorkflowOpenQuestion,
  WorkflowRun,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import * as Answers from "./workflowAnswers.ts";

const environmentId = EnvironmentId.make("env");
const host = { environmentId, label: "Host" };
const direct = new Connection.BearerConnectionTarget({ ...host, connectionId: "address" });
const relay = new Connection.RelayConnectionTarget(host);
const q = { runId: "run", name: "review", askedAt: "t", askingId: "a", thread: null, request: {} };
const revised = { ...q, request: { revisionHash: "new" } };
const legacy = { ...q, askingId: undefined };
const policy = "remote-reachable";
const auth = { policy, bootstrapMethods: [], sessionMethods: [], sessionCookieName: "s" } as const;
const run = { runId: "run" } as WorkflowRun;

function setup(target: Connection.ConnectionTarget = direct, modern = true) {
  const registry = AtomRegistry.make();
  const entry = { target, profile: Option.none(), enabled: true };
  const raw = AsyncResult.success<AuthSessionState>({
    auth,
    authenticated: true,
    permissions: ["orchestration:operate"],
    ...(modern && { sessionId: AuthSessionId.make("one") }),
  });
  const pairing = { entry, target, raw, transport: {}, registration: 1 };
  const initial = { ...pairing, permitted: true, blocked: false };
  const client = Atom.make<Answers.WorkflowAnswerClient>(initial);
  const access = Answers.workflowAnswerAccess((get) => get(client));
  const set = (patch: Partial<Answers.WorkflowAnswerClient>) =>
    registry.set(client, { ...initial, ...patch });
  const sent: WorkflowAnswerInput[] = [];
  const io = {
    questions: [] as WorkflowOpenQuestion[],
    reply: undefined as WorkflowAnswerResult,
    reads: 0,
    reconnect: false,
  };
  const send = async (_: unknown, input: WorkflowAnswerInput) => {
    sent.push(input);
    if (io.reconnect) set({ transport: {} });
    return AsyncResult.success(io.reply);
  };
  const readRun = async () => {
    io.reads++;
    return AsyncResult.success({ run, questions: io.questions, steps: [], references: [] });
  };
  const next = () => String(sent.length);
  const screen = Answers.workflowRunAnswers(environmentId, "run", access, next, send, readRun);
  registry.mount(screen);
  const read = () => registry.get(screen);
  const note = (ask: WorkflowOpenQuestion = q) => read().notes.get(Answers.questionKey(ask))!;
  const edit = (text: string, ask = q) => read().writeDraft(ask, { for: "Hold", text });
  const submit = () => read().sendAnswer(q, "Hold");
  const retry = () => read().retryConfirmation(note().held[0]!);
  const actions = { set, read, note, edit, submit, retry };
  return { ...actions, raw, entry, sent, io, [Symbol.dispose]: () => registry.dispose() };
}

it.each([direct, relay])("keeps notes only for the same pairing on %s", async (target) => {
  for (const modern of [true, false]) {
    using s = setup(target, modern);
    const { raw, entry, set, read, note } = s;
    const session = raw.value;
    s.edit("first");
    await s.submit();
    s.edit("private");
    const stale = read();
    set({ raw: AsyncResult.waiting(raw), transport: {} });
    expect(read().canAnswer).toBe(false);
    expect(Answers.unsentText(note())).toBe("private");
    await s.submit();
    await s.retry();
    expect(s.io.reads).toBe(0);
    set({ target: undefined, transport: null, raw: AsyncResult.initial() });
    expect(Answers.unsentText(note())).toBe("private");
    const connectionId = "learned:env:https://lan.example" + (target === direct ? "@address" : "");
    const learned = new Connection.BearerConnectionTarget({ ...host, connectionId });
    const renamed = Connection.entryWithLabel(entry, "Renamed");
    const fresh = AsyncResult.success({ ...session });
    set({ entry: renamed, target: learned, raw: fresh, transport: {} });
    expect(read().canAnswer).toBe(true);
    expect(note().draft?.text).toBe("private");
    await stale.sendAnswer(q, "Hold");
    expect(s.sent).toHaveLength(1);
    for (const patch of [
      { raw: AsyncResult.success({ ...session, permissions: [] }) },
      { raw: AsyncResult.success({ ...session, authenticated: false }) },
      { raw: AsyncResult.success({ ...session, sessionId: AuthSessionId.make("two") }) },
      { entry: { ...entry, unsupportedReason: "update" } },
      { registration: null },
      { registration: 2 },
    ]) {
      set(patch);
      expect(read().notes.size).toBe(0);
    }
  }
});

it("refuses older peers, open or revised questions and connection changes", async () => {
  using s = setup();
  await s.read().sendAnswer(legacy, "Hold");
  await s.read().retryConfirmation(s.note(legacy).held[0]!);
  expect(s.io.reads).toBe(0);
  s.edit("mine");
  await s.submit();
  for (const [question, notice] of [
    [q, "still_open"],
    [revised, "revision_changed"],
    [legacy, undefined],
  ] as const) {
    s.io.questions = [question];
    await s.retry();
    expect(s.note().held[0]).toMatchObject({ notice, outcome: "unconfirmed" });
  }
  s.io.questions = [];
  const pending = Promise.all([s.retry(), s.submit(), s.retry()]);
  s.set({ transport: {} });
  await pending;
  expect(s.io.reads).toBe(4);
  expect(s.sent).toHaveLength(2);
  s.io.reply = { disposition: "not_open" };
  s.io.reconnect = true;
  await s.retry();
  expect(s.note().held[0]?.outcome).toBe("unconfirmed");
  s.io.reconnect = false;
  await s.retry();
  expect(s.note().held[0]?.outcome).toBe("not_open");
  expect(s.note().draft?.text).toBe("mine");
});

it.each([" original ", "later"])("only clears the confirmed note with draft %s", async (edit) => {
  using s = setup();
  s.edit("original");
  await s.submit();
  s.edit("other");
  await s.submit();
  s.io.reply = { disposition: "already_recorded" };
  const pending = s.retry();
  s.edit(edit);
  await pending;
  expect(s.sent[2]).toEqual(s.sent[0]);
  expect(s.note().draft?.text).toBe(edit === "later" ? edit : undefined);
  expect(s.note().held).toMatchObject([{ outcome: "not_open", input: { reason: "other" } }]);
});

it("collapses only the closed snapshot and reveals new or edited notes", () => {
  using s = setup();
  const closed = (hidden: readonly Answers.Note[] = []) =>
    Answers.closedNotes(s.read().notes, "run", [], hidden);
  s.edit("mine");
  const hidden = closed().closed;
  expect(closed(hidden).collapsed).toBe(true);
  expect(closed().collapsed).toBe(false);
  s.edit("new", revised);
  expect(closed(hidden).collapsed).toBe(false);
  const both = closed().closed;
  s.edit("edited");
  expect(closed(both).collapsed).toBe(false);
  expect(closed().closed.map(Answers.unsentText)).toEqual(["edited", "new"]);
});
