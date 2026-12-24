import {
  AuthDiagnosticsReadScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  EnvironmentId,
  EventId,
  RunAttemptId,
  RunDiagnosticsError,
  type RunDiagnosticsInput,
  RunId,
  type ServerConfig,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { scopeRequiredError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import {
  createRunDiagnosticsAtoms,
  createRunDiagnosticsLookup,
  runDiagnosticsChoices,
  type RunDiagnosticsAvailability,
  type RunDiagnosticsLookupClient,
  type RunDiagnosticsPage,
  type RunDiagnosticsReply,
  type RunDiagnosticsTarget,
} from "./runDiagnostics.ts";
import { deriveWorkGraph, threadWorkKey } from "./sources.ts";
import { workflowWorkNodes } from "./workflowSource.ts";
import {
  at,
  attempt,
  childDetail,
  environmentId,
  nativeTask,
  leadId,
  projection,
  requestItem,
  run as threadRun,
  sources,
} from "./workTestFixtures.ts";

const run = { threadId: ThreadId.make("child"), runId: RunId.make("run") };
const attemptId = (attempt: number) => RunAttemptId.make(`attempt-${attempt}`);
const target = (attempt: number): RunDiagnosticsTarget => ({
  ...run,
  type: "attempt",
  attemptId: attemptId(attempt),
});
const page = (
  attempt: number | null,
  eventId: string,
  nextCursor: string | null = null,
): RunDiagnosticsPage => ({
  ...run,
  type: "run",
  attemptId: attempt === null ? null : attemptId(attempt),
  checkedAt: at(5),
  run: { status: "failed" },
  attempts: [],
  attemptsTruncated: false,
  records: [
    {
      type: "committed",
      eventId: EventId.make(eventId),
      change: "run-attempt.updated",
      attemptId: null,
      status: "failed",
      recordedAt: at(4),
      trace: null,
    },
  ],
  nextCursor,
  coverage: {
    history: nextCursor === null ? "complete" : "more",
    traces: "complete",
    tracesSince: at(0),
    unverifiedWithheld: false,
  },
});

/** A server whose replies the test releases by hand, so a late one can arrive after a change. */
function setup(availability: RunDiagnosticsAvailability = "ready") {
  const requests: Array<{
    readonly target: RunDiagnosticsTarget;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    readonly answer: (result: RunDiagnosticsPage) => void;
    readonly reply: (reply: RunDiagnosticsReply) => void;
    readonly fail: () => void;
  }> = [];
  const client: RunDiagnosticsLookupClient = {
    availability: () => availability,
    lookup: ({ target: of, cursor }, signal) =>
      new Promise((resolve, reject) => {
        requests.push({
          target: of,
          cursor,
          signal,
          answer: (result) => resolve({ kind: "result", result }),
          reply: resolve,
          fail: () => reject(new Error("socket closed")),
        });
      }),
  };
  const lookup = createRunDiagnosticsLookup(client);
  return { lookup, requests, check: (of: RunDiagnosticsTarget) => lookup.check(environmentId, of) };
}

describe("createRunDiagnosticsLookup", () => {
  it("sends nothing until asked, one request per ask, and none when it is not offered", async () => {
    const { lookup, requests, check } = setup();
    lookup.subscribe(() => {});
    await lookup.loadEarlier();
    lookup.clear();
    expect(requests).toEqual([]);

    const checking = check(target(1));
    expect(lookup.getSnapshot().kind).toBe("loading");
    requests[0]!.fail();
    await checking;
    // A failed lookup says so and is not retried.
    expect(lookup.getSnapshot().kind).toBe("unavailable");
    expect(requests).toHaveLength(1);

    for (const availability of ["hidden", "upgrade_required"] as const) {
      const closed = setup(availability);
      await closed.check(target(1));
      expect(closed.requests).toEqual([]);
      expect(closed.lookup.getSnapshot().kind).toBe(
        availability === "hidden" ? "idle" : "upgrade_required",
      );
    }
  });

  it("never shows a late reply under a newer selection or after the context changed", async () => {
    const { lookup, requests, check } = setup();
    const first = check(target(1));
    const second = check(target(2));
    expect(requests[0]!.signal.aborted).toBe(true);
    expect([lookup.isAbout(target(1)), lookup.isAbout(target(2))]).toEqual([false, true]);
    requests[1]!.answer(page(2, "second"));
    await second;
    requests[0]!.answer(page(1, "first"));
    await first;
    expect(lookup.getSnapshot()).toMatchObject({ result: { records: [{ eventId: "second" }] } });

    const third = check(target(1));
    lookup.clear();
    expect(requests[2]!.signal.aborted).toBe(true);
    requests[2]!.answer(page(1, "third"));
    await third;
    expect(lookup.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("rejects a reply about another attempt, the whole run or another run", async () => {
    for (const answer of [
      page(2, "other"),
      page(null, "whole-run"),
      { ...page(1, "other-run"), runId: RunId.make("other") },
    ]) {
      const { lookup, requests, check } = setup();
      const checking = check(target(1));
      requests[0]!.answer(answer);
      await checking;
      expect(lookup.getSnapshot()).toEqual({ kind: "unavailable" });
    }
  });

  it("pages back within the same target and starts over on a refresh", async () => {
    const { lookup, requests, check } = setup();
    const checking = check(target(1));
    requests[0]!.answer(page(1, "newest", "cursor-1"));
    await checking;
    const earlier = lookup.loadEarlier();
    expect(requests[1]).toMatchObject({ cursor: "cursor-1", target: target(1) });
    requests[1]!.answer(page(1, "older"));
    await earlier;
    expect(lookup.getSnapshot()).toMatchObject({
      result: {
        records: [{ eventId: "newest" }, { eventId: "older" }],
        nextCursor: null,
        coverage: { history: "complete" },
      },
    });
    await lookup.loadEarlier();
    expect(requests).toHaveLength(2);

    const refreshing = check(target(1));
    expect(requests[2]!.cursor).toBeUndefined();
    requests[2]!.reply({ kind: "disconnected" });
    await refreshing;
    expect(lookup.getSnapshot()).toEqual({ kind: "disconnected" });
  });
});

const configServing = (runDiagnostics?: boolean) =>
  ({ environment: { capabilities: { runDiagnostics } } }) as unknown as ServerConfig;

/** The atoms over one connection: `query` stands in for the server, `null` for no connection. */
function connected(options: {
  readonly permissions?: ReadonlyArray<AuthEnvironmentScope>;
  readonly query?: Effect.Effect<unknown, unknown> | null;
}) {
  const { permissions = [AuthOrchestrationReadScope, AuthDiagnosticsReadScope], query = null } =
    options;
  const inputs: RunDiagnosticsInput[] = [];
  const session = {
    client: {
      [WS_METHODS.diagnosticsGetRunDiagnostics]: (input: RunDiagnosticsInput) => {
        inputs.push(input);
        return query;
      },
    },
  } as unknown as RpcSession;
  const supervisor = SubscriptionRef.make(
    query === null ? Option.none() : Option.some(session),
  ).pipe(
    Effect.map(
      (current) =>
        ({
          target: { environmentId, label: "Laptop" },
          session: current,
        }) as unknown as EnvironmentSupervisor["Service"],
    ),
  );
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (_id, effect) => Effect.provideServiceEffect(effect, EnvironmentSupervisor, supervisor),
    } as Partial<EnvironmentRegistry["Service"]> as EnvironmentRegistry["Service"]),
  );
  const registry = AtomRegistry.make({
    initialValues: [
      [
        createEnvironmentSessionAtoms(runtime).sessionStateAtom(environmentId),
        AsyncResult.success({ authenticated: true, permissions } as unknown as AuthSessionState),
      ],
    ],
  });
  const config = Atom.make<ServerConfig | null>(configServing(true));
  const { availabilityAtom, lookupClient } = createRunDiagnosticsAtoms(runtime, () => config);
  return { registry, config, availabilityAtom, client: lookupClient(registry), inputs };
}

describe("createRunDiagnosticsAtoms", () => {
  it("offers the query as soon as the server's config says it serves it", () => {
    const { registry, config, availabilityAtom, client } = connected({});
    registry.set(config, null);
    const seen: RunDiagnosticsAvailability[] = [];
    registry.subscribe(availabilityAtom(environmentId), (value) => seen.push(value), {
      immediate: true,
    });
    registry.set(config, configServing());
    registry.set(config, configServing(true));
    expect(seen).toEqual(["upgrade_required", "ready"]);
    expect(client.availability(environmentId)).toBe("ready");
    expect(registry.get(availabilityAtom(null))).toBe("hidden");
  });

  it("hides it and sends nothing for a viewer missing either permission", async () => {
    for (const permissions of [[AuthOrchestrationReadScope], [AuthDiagnosticsReadScope], []]) {
      const { client, inputs } = connected({
        permissions,
        query: Effect.succeed(page(1, "secret")),
      });
      expect(client.availability(environmentId)).toBe("hidden");
      const reply = await client.lookup(
        { environmentId, target: target(1) },
        new AbortController().signal,
      );
      expect(reply).toEqual({ kind: "unavailable" });
      expect(inputs).toEqual([]);
    }
  });

  it("sends exactly the target and cursor, and passes the answer through", async () => {
    const result = page(1, "newest", "cursor-2");
    const { client, inputs } = connected({ query: Effect.succeed(result) });
    const { signal } = new AbortController();
    const request = { environmentId, target: target(1) };
    expect(await client.lookup(request, signal)).toEqual({ kind: "result", result });
    await client.lookup({ ...request, cursor: "cursor-1" }, signal);
    expect(inputs).toEqual([{ target: target(1) }, { target: target(1), cursor: "cursor-1" }]);
  });

  it("tells a slow server and a lost connection apart from every other failure", async () => {
    using _defects = vi.spyOn(console, "error").mockImplementation(() => {});
    const socketClosed = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });
    for (const [query, kind] of [
      [Effect.fail(new RunDiagnosticsError({ reason: "timeout" })), "timed_out"],
      [Effect.fail(new RunDiagnosticsError({ reason: "unavailable" })), "unavailable"],
      [Effect.fail(scopeRequiredError(AuthDiagnosticsReadScope)), "unavailable"],
      [Effect.die(new Error("Unknown request tag")), "unavailable"],
      [Effect.fail(socketClosed), "disconnected"],
      // Closing a session interrupts its requests, which can beat the socket's own error.
      [Effect.interrupt, "disconnected"],
      [null, "disconnected"],
    ] as const) {
      const { client, inputs } = connected({ query });
      const reply = await client.lookup(
        { environmentId, target: target(1) },
        new AbortController().signal,
      );
      expect(reply).toEqual({ kind });
      expect(inputs).toHaveLength(query === null ? 0 : 1);
    }
  });

  it("stops the request on its way when the viewer leaves", async () => {
    const started = Promise.withResolvers<void>();
    let stopped = false;
    const { client } = connected({
      query: Effect.sync(() => started.resolve()).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => (stopped = true))),
      ),
    });
    const lookup = createRunDiagnosticsLookup(client);
    const checking = lookup.check(environmentId, target(1));
    await started.promise;
    lookup.clear();
    await checking;
    expect(stopped).toBe(true);
    expect(lookup.getSnapshot()).toEqual({ kind: "idle" });
  });
});

describe("runDiagnosticsChoices", () => {
  const linkedId = EnvironmentId.make("linked");
  const workflow = (linked: boolean) =>
    workflowWorkNodes(environmentId, {
      run: {
        runId: "wf",
        workflow: "drafts",
        version: 1,
        title: "Drafts",
        status: "running",
        detail: null,
        result: null,
        pauses: 0,
        retired: false,
        resumesAt: null,
        parentRunId: null,
        parentStep: null,
        startedAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:02:00.000Z",
        endedAt: null,
      },
      steps: [
        {
          name: "test",
          kind: "agent",
          status: "running",
          attempts: 2,
          detail: null,
          threadId: "child",
          environmentId: linked ? linkedId : null,
          result: null,
          said: null,
          startedAt: "2026-06-20T00:01:00.000Z",
          endedAt: null,
        },
      ],
      references: [],
      questions: [],
    });
  const step = { type: "workflow_step", workflowRunId: "wf", step: "test", attempt: 2 };

  it("asks the workflow's own server about a step whose thread is on a linked computer", () => {
    const { nodes } = deriveWorkGraph(sources({ workflow: workflow(true) }));
    const node = nodes.get("remote:linked:child")!;
    expect(node).toMatchObject({ target: null, environmentId: linkedId });
    const choices = runDiagnosticsChoices(node);
    expect(choices).toMatchObject([{ kind: "step", environmentId }]);
    // The target goes to the server as it is, so it holds nothing the server did not ask for.
    expect(choices[0]!.target).toEqual(step);
  });

  it("offers an opened step's attempts, its whole run and the step, newest attempt first asked", () => {
    const child = ThreadId.make("child");
    const { nodes } = deriveWorkGraph(
      sources({
        workflow: workflow(false),
        details: new Map([
          ...sources().details,
          [
            child,
            childDetail("child", {
              runs: [threadRun("child-run", { threadId: child })],
              attempts: [
                attempt("child-run", 1, { status: "failed" }),
                attempt("child-run", 2, { status: "pending", startedAt: null }),
              ],
            }),
          ],
        ]),
      }),
    );
    const choices = runDiagnosticsChoices(nodes.get(threadWorkKey(child))!);
    expect(choices.map(({ kind, preferred }) => [kind, preferred])).toEqual([
      ["attempt", false],
      ["attempt", true],
      ["run", false],
      ["step", false],
    ]);
    expect(choices[1]).toMatchObject({ notStarted: true });
    expect(choices[3]!.target).toEqual(step);
  });

  it("asks a linked agent's own server, and nothing about work with no run", () => {
    const remoteChild = {
      environmentId: linkedId,
      threadId: ThreadId.make("far"),
      label: "Laptop",
      runId: RunId.make("far-run"),
    };
    const lead = projection({
      items: [requestItem("lead-run")],
      subagents: [nativeTask("native"), nativeTask("far", { origin: "app_owned", remoteChild })],
    });
    const { nodes } = deriveWorkGraph(sources({ details: new Map([[leadId, lead]]) }));
    expect(nodes.get("remote:linked:far")).toMatchObject({ environmentId: linkedId });
    expect(runDiagnosticsChoices(nodes.get("remote:linked:far")!)).toMatchObject([
      { kind: "run", environmentId: linkedId, preferred: true, target: { runId: "far-run" } },
    ]);
    expect(nodes.get("task:native")).toMatchObject({ environmentId });
    expect(runDiagnosticsChoices(nodes.get("task:native")!)).toEqual([]);
  });
});
