import * as Connection from "@t3tools/client-runtime/connection";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import type {
  WorkflowAnswerInput,
  WorkflowAnswerResult,
  WorkflowRunDetail,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import * as Answers from "./workflowRunAnswers";

const environmentId = EnvironmentId.make("env");
const host = { environmentId, label: "Host" };
const pair = (relay = false): Connection.ConnectionCatalogEntry => ({
  target: relay
    ? new Connection.RelayConnectionTarget(host)
    : new Connection.BearerConnectionTarget({ ...host, connectionId: "address" }),
  profile: Option.none(),
  enabled: true,
});
function learn(entry: Connection.ConnectionCatalogEntry, drop = false) {
  return Connection.entryWithRoutes(
    entry,
    Connection.mergeLearnedRoutes({
      entry,
      activeRoute: entry,
      allowInsecure: false,
      reported: drop ? [] : [{ httpBaseUrl: "https://lan.example/", kind: "tailnet" }],
    })!,
  );
}
const signedIn = (id?: string) =>
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    permissions: ["orchestration:operate"],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "session",
    },
    ...(id && { sessionId: AuthSessionId.make(id) }),
  });
const q = { name: "review", runId: "run", askingId: "a", askedAt: "t", thread: null, request: {} };
const revise = { value: "Revise", requireReason: true, description: null };

function setup(entry = pair(), target = entry.target, raw = signedIn()) {
  const registry = AtomRegistry.make();
  const transport = {};
  const state = { raw, entry, target, registration: 1, permitted: true, blocked: false, transport };
  const client = Atom.make<Answers.WorkflowAnswerClient>(state).pipe(Atom.keepAlive);
  const access = Answers.workflowAnswerAccess((get) => get(client));
  const sent: WorkflowAnswerInput[] = [];
  const late = Promise.withResolvers<WorkflowAnswerResult>();
  const replies = [Promise.resolve(undefined), late.promise];
  const send = async (_: unknown, input: WorkflowAnswerInput) => {
    sent.push(input);
    return AsyncResult.success(await (replies.shift() ?? late.promise));
  };
  const nextId = () => String(sent.length);
  const fresh = Promise.withResolvers<WorkflowRunDetail>();
  const readRun = async () => AsyncResult.success(await fresh.promise);
  const mount = () =>
    Answers.workflowRunAnswers(environmentId, q.runId, access, nextId, send, readRun);
  let screen = mount();
  const read = () => registry.get(screen);
  return {
    read,
    sent,
    late,
    replies,
    fresh,
    raw,
    set: (change: Partial<Answers.WorkflowAnswerClient>) =>
      registry.update(client, (previous) => ({ ...previous, ...change })),
    leave: registry.mount(screen),
    mount() {
      screen = mount();
      registry.mount(screen);
    },
    note: () => read().notes.get(Answers.workflowAnswerKey(q)),
    edit: (text: string) => read().edit(q, { for: revise.value, text }),
    submit: () => read().submit(q, revise),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const detail = (questions?: WorkflowRunDetail["questions"]): WorkflowRunDetail => ({
  run: {
    runId: "run",
    workflow: "w",
    title: "Run",
    status: "running",
    version: 1,
    startedAt: "t",
    updatedAt: "t",
    endedAt: null,
    parentRunId: null,
    parentStep: null,
    resumesAt: null,
    retired: false,
    pauses: 0,
    result: null,
    detail: null,
  },
  steps: [],
  references: [],
  questions,
});

it("cannot retry an older host's answer without a submission", async () => {
  using screen = setup();
  const legacy = { ...q, askingId: undefined };
  await screen.read().submit(legacy, { ...revise, requireReason: false });
  const attempt = screen.read().notes.get(Answers.workflowAnswerKey(legacy))!.attempts[0]!;
  screen.fresh.resolve(detail([]));
  expect(await screen.read().retryConfirmation(attempt)).toBeUndefined();
  expect(screen.sent).toHaveLength(1);
});

it("never sends a choice the server closed, and names the others by their label", async () => {
  using screen = setup();
  const disabledReason = "Only a draft that passed the check can be applied.";
  const approve = { value: "approve", label: "Approve & Apply", requireReason: false };
  const choices = { ...approve, description: null };
  expect(await screen.read().submit(q, { ...choices, disabledReason })).toEqual({
    outcome: "blocked",
  });
  expect(screen.sent).toEqual([]);
  expect(screen.note()).toBeUndefined();
  await screen.read().submit(q, { ...revise, value: "revise", label: "Revise" });
  expect(screen.note()?.draft?.for).toBe("Revise");
  await screen.read().submit(q, choices);
  expect(screen.sent.map(({ choice }) => choice)).toEqual(["approve"]);
  expect(screen.note()?.attempts.map(({ label }) => label)).toEqual(["Approve & Apply"]);
});

it("answers one question per double-tap, and another while a reply is in flight", async () => {
  using clock = vi.spyOn(performance, "now").mockReturnValue(0);
  using screen = setup();
  screen.replies.length = 0;
  const [a, b, c] = ["a", "b", "c"].map((askingId) => ({ ...q, askingId }));
  const tap = (question: typeof q, requireReason = false) =>
    screen.read().submit(question, { ...revise, requireReason });
  const pending = tap(a!);
  clock.mockReturnValue(3_000);
  screen.read().shown([b!, c!]);
  clock.mockReturnValue(3_050);
  expect(await tap(b!)).toEqual({ outcome: "blocked" });
  clock.mockReturnValue(3_500);
  // Asking for a reason sends nothing, so it holds up no other question.
  await tap(c!, true);
  void tap(b!);
  expect(screen.sent.map((input) => input.submission?.askingId)).toEqual(["a", "b"]);
  screen.late.resolve({ disposition: "recorded" });
  await pending;
  clock.mockReturnValue(3_550);
  expect(await tap(c!)).toEqual({ outcome: "blocked" });
  clock.mockReturnValue(4_000);
  await tap(c!);
  expect(screen.sent.map((input) => input.submission?.askingId)).toEqual(["a", "b", "c"]);
});

it("keeps the wait after one answer when another's reply comes back unrecorded", async () => {
  using clock = vi.spyOn(performance, "now").mockReturnValue(0);
  using screen = setup();
  screen.replies.reverse();
  const b = { ...q, askingId: "b" };
  const tap = (question: typeof q, value: string) =>
    screen.read().submit(question, { ...revise, value, requireReason: false });
  const sent = () => screen.sent.map((input) => [input.submission?.askingId, input.choice]);
  const pending = tap(q, "Hold");
  clock.mockReturnValue(3_000);
  await tap(b, "Approve");
  screen.read().shown([q]);
  clock.mockReturnValue(3_010);
  screen.late.resolve(undefined);
  await pending;
  clock.mockReturnValue(3_050);
  expect(await tap(q, "Approve")).toEqual({ outcome: "blocked" });
  // Its own reply is still settling, which never holds up the same question.
  clock.mockReturnValue(3_500);
  await tap(q, "Approve");
  expect(sent()).toEqual([
    ["a", "Hold"],
    ["b", "Approve"],
    ["a", "Approve"],
  ]);
});

it.each([
  ["still_open", [q]],
  ["revision_changed", [{ ...q, request: { revisionHash: "new" } }]],
  ["uncertain", undefined],
  ["reconnected", []],
] as const)("never replays an answer when %s", async (kind, questions) => {
  using screen = setup();
  screen.edit("mine");
  await screen.submit();
  const pending = screen.read().retryConfirmation(screen.note()!.attempts[0]!);
  if (kind === "reconnected") screen.set({ transport: {} });
  screen.fresh.resolve(detail(questions));
  expect((await pending)?.kind).toBe(kind === "reconnected" ? undefined : kind);
  expect(screen.sent).toHaveLength(1);
  expect(screen.note()?.attempts[0]?.outcome).toBe("unconfirmed");
});

it.each([
  ["not_open", "mine", ["mine"]],
  ["already_recorded", undefined, []],
  ["already_recorded", "other", ["other"]],
] as const)("confirms original only (%s, draft %s)", async (disposition, draft, kept) => {
  using screen = setup();
  screen.edit("mine");
  await screen.submit();
  screen.fresh.resolve(detail([]));
  screen.late.resolve({ disposition });
  if (draft === "other") {
    screen.replies.unshift(Promise.resolve(undefined));
    screen.edit("other");
    await screen.submit();
  }
  await screen.read().retryConfirmation(screen.note()!.attempts[0]!);
  expect(screen.sent).toHaveLength(draft === "other" ? 3 : 2);
  expect(screen.sent.at(-1)).toEqual(screen.sent[0]);
  expect(screen.note()?.closed).toBe(true);
  expect(screen.note()?.attempts.map((a) => [a.input.reason, a.outcome])).toEqual(
    kept.map((reason) => [reason, "not_open"]),
  );
  expect(screen.note()?.draft?.text).toBe(draft);
});

it.each([
  ["direct", pair(), undefined],
  ["relay", pair(true), "one"],
  ["relay learned", learn(pair(true)), "one"],
  ["legacy relay", pair(true), undefined],
  ["legacy relay learned", learn(pair(true)), undefined],
] as const)(
  "retains %s through revalidation and reconnect but isolates replacement",
  async (_, entry, id) => {
    const { target } = entry;
    using screen = setup(entry, target, signedIn(id));
    screen.edit("first");
    const pending = screen.submit();
    expect(screen.sent).toHaveLength(1);
    screen.set({ raw: AsyncResult.waiting(screen.raw) });
    expect(screen.read()).toMatchObject({ canEdit: true, canAnswer: false });
    screen.set({ target: undefined, entry: Connection.entryWithLabel(entry, "Renamed") });
    expect((await pending)?.outcome).toBe("unconfirmed");
    expect(screen.read().canAnswer).toBe(false);
    await screen.submit();
    expect(screen.sent).toHaveLength(1);
    screen.edit("offline edit");
    const raw = AsyncResult.fail(new Error("offline"), {
      previousSuccess: Option.some(screen.raw),
    });
    screen.set({ target, raw });
    expect(screen.note()?.draft?.text).toBe("offline edit");
    const other = pair(Connection.hasRelayRoute(entry));
    screen.set({ entry: undefined });
    expect(screen.note()).toBeUndefined();
    screen.set({ entry: other, registration: null });
    expect(screen.note()).toBeUndefined();
    screen.set({ registration: 2, entry: other, target: other.target, raw: screen.raw });
    expect(screen.read().canAnswer).toBe(true);
    expect(screen.note()).toBeUndefined();
    screen.set({ registration: 1, entry, target, raw: signedIn(id) });
    expect(screen.note()?.draft?.text).toBe("offline edit");
    expect(screen.note()?.attempts[0]?.outcome).toBe("unconfirmed");
    screen.edit("first");
    screen.late.resolve({ disposition: "already_recorded" });
    await screen.submit();
    expect(screen.sent[0]?.submission?.askingId).toBe("a");
    expect(screen.sent[1]).toEqual(screen.sent[0]);
    expect(screen.note()?.draft).toBeNull();
    expect(screen.note()?.attempts).toEqual([]);
  },
);

it.each([false, true])("follows live renames and dropped learned routes (relay %s)", (relay) => {
  const saved = pair(relay);
  const learned = learn(saved);
  const renamed = Connection.entryWithLabel(learned, "Renamed");
  using screen = setup(renamed, saved.target);
  expect(screen.read().canAnswer).toBe(true);
  screen.edit("mine");
  screen.set({ target: learned.target });
  expect(screen.note()?.draft?.text).toBe("mine");
  const dropped = learn(renamed, true);
  screen.set({ entry: dropped });
  expect(screen.read().canAnswer).toBe(true);
  expect(screen.note()?.draft?.text).toBe("mine");
  using fresh = setup(dropped, learned.target, signedIn("one"));
  expect(fresh.read().canAnswer).toBe(true);
  if (relay) {
    screen.set({ entry: pair() });
    expect(screen.note()).toBeUndefined();
    expect(screen.read().canAnswer).toBe(false);
  }
});

it.each([false, true])("rejects stale handles and denied sessions (relay %s)", async (relay) => {
  const owner = signedIn("one");
  using screen = setup(pair(relay), undefined, owner);
  screen.edit("mine");
  const stale = screen.read();
  const denial = new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "test",
  });
  screen.set({ raw: AsyncResult.fail(denial, { previousSuccess: Option.some(owner) }) });
  expect(screen.note()).toBeUndefined();
  expect(screen.read().canAnswer).toBe(false);
  stale.edit(q, { for: revise.value, text: "late" });
  await stale.submit(q, revise);
  expect(screen.sent).toEqual([]);
  screen.set({ raw: owner });
  expect(screen.note()?.draft?.text).toBe("mine");
  screen.set({ raw: AsyncResult.waiting(signedIn("two")) });
  expect(screen.note()).toBeUndefined();
});

it.each(["recorded", "not_open"] as const)(
  "keeps edits through late %s, session switch, remount and a new question",
  async (disposition) => {
    let now = 0;
    // Each answer comes once the last has settled.
    using _clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 500));
    using screen = setup();
    screen.edit("first");
    await screen.submit();
    screen.edit("second");
    const pending = screen.submit();
    expect(screen.sent[1]?.submission).not.toEqual(screen.sent[0]?.submission);
    screen.edit("last edit");
    screen.set({ raw: signedIn("other") });
    expect(screen.note()).toBeUndefined();
    screen.edit("other draft");
    screen.leave();
    screen.late.resolve({ disposition });
    expect(await pending).toBeUndefined();
    screen.mount();
    expect(screen.note()?.draft?.text).toBe("other draft");
    screen.set({ raw: signedIn() });
    expect(screen.note()?.draft?.text).toBe("last edit");
    const attempts = screen.note()?.attempts.map(({ input, outcome }) => [input.reason, outcome]);
    expect(attempts).toEqual(
      disposition === "recorded"
        ? [["first", "not_open"]]
        : [
            ["first", "unconfirmed"],
            ["second", "not_open"],
          ],
    );
    await screen.submit();
    expect(screen.sent).toHaveLength(2);
    for (const next of [
      { ...q, askingId: "b" },
      { ...q, request: { revisionHash: "new" } },
    ]) {
      expect(screen.read().notes.get(Answers.workflowAnswerKey(next))).toBeUndefined();
      const index = screen.sent.length;
      screen.read().edit(next, { for: revise.value, text: "first" });
      await screen.read().submit(next, revise);
      const submission = screen.sent[index]?.submission;
      expect(submission).toEqual({ askingId: next.askingId, submissionId: String(index) });
    }
  },
);
