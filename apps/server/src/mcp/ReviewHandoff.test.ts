// oxlint-disable effecttsgo/node-builtin-import -- reviews real worktrees of a real temporary git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { PLAIN_REVIEW_FORMAT } from "./delegatedTaskModes.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const environmentId = EnvironmentId.make("environment:review-handoff");
const projectId = ProjectId.make("project:review-handoff");
const otherProjectId = ProjectId.make("project:elsewhere");
const coordinator = ThreadId.make("thread:coordinator");
const byUser = { createdBy: "user", creationSource: "web" } as const;

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "review-handoff", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "review-handoff", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

/** A project repository whose worktrees sit outside it, as T3 creates them. */
const repository = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-handoff-")),
    );
    const project = NodePath.join(root, "project");
    NodeFS.mkdirSync(project);
    git(project, "init", "-b", "main");
    git(project, "commit", "--allow-empty", "-m", "base");
    const finishLine = NodePath.join(project, "FINISH.md");
    NodeFS.writeFileSync(finishLine, "# Finish line\n");
    const commit = (cwd: string, name: string) => {
      NodeFS.writeFileSync(NodePath.join(cwd, `${name}.ts`), `export const ${name} = 1;\n`);
      git(cwd, "add", ".");
      git(cwd, "commit", "-m", name);
      return git(cwd, "rev-parse", "HEAD");
    };
    const worktree = (name: string) => {
      const dir = NodePath.join(root, name);
      git(project, "worktree", "add", "-b", name, dir, "HEAD");
      return { dir, first: commit(dir, "first"), head: commit(dir, "second") };
    };
    return {
      root,
      project,
      finishLine,
      commit,
      worktree,
      baseSha: git(project, "rev-parse", "HEAD"),
    };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

const makeWorld = Effect.fn("makeWorld")(function* (
  turns: ReadonlyArray<McpToolkitSupport.ScriptedStartedTurn>,
) {
  const repo = yield* repository;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const server = yield* McpServer.McpServer;
  const sql = yield* SqlClient.SqlClient;
  for (const id of [projectId, otherProjectId]) {
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${id}, ${id}, ${repo.project}, '[]', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')`;
  }
  let commands = 0;
  const dispatch = (command: OrchestrationV2Command) => orchestrator.dispatch(command);
  const commandId = () => CommandId.make(`command:${(commands += 1)}`);

  const call = (
    threadId: ThreadId,
    name: string,
    args: Record<string, unknown>,
    inEnvironment = environmentId,
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: inEnvironment,
        requestNamespace: `session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `session:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  const succeed = <A>(result: McpSchema.CallToolResult) => {
    assert.isFalse(result.isError === true, JSON.stringify(result.content));
    return result.structuredContent as A;
  };
  const refusalOf = (result: McpSchema.CallToolResult) => {
    assert.isTrue(result.isError === true, JSON.stringify(result.structuredContent));
    return JSON.stringify(result.content);
  };

  const createThread = Effect.fn("createThread")(function* (
    threadId: ThreadId,
    extra: Partial<Extract<OrchestrationV2Command, { type: "thread.create" }>> = {},
  ) {
    yield* dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...byUser,
      ...extra,
    });
    yield* dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "Coordinate the slices.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...byUser,
    });
    yield* worker.drain();
    return threadId;
  });
  yield* createThread(coordinator);

  /** A worker in a worktree of its own. */
  const startWorker = Effect.fn("startWorker")(function* (
    name: string,
    parent: ThreadId = coordinator,
  ) {
    const worktree = repo.worktree(name);
    const { childThreadId } = succeed<{ childThreadId: ThreadId }>(
      yield* call(parent, "delegate_task", { task: `Build ${name}.`, title: name }),
    );
    yield* worker.drain();
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: commandId(),
      threadId: childThreadId,
      worktreePath: worktree.dir,
    });
    return { ...worktree, threadId: childThreadId };
  });
  const launch = Effect.fn("launch")(function* (from: ThreadId, title: string) {
    const { threadId } = succeed<{ threadId: ThreadId }>(
      yield* call(from, "t3_thread_launch", { title, message: "Continue the slices." }),
    );
    yield* worker.drain();
    return threadId;
  });
  const reviewOf = (slice: { readonly dir: string; readonly head: string }) => ({
    repo: slice.dir,
    baseSha: repo.baseSha,
    headSha: slice.head,
    finishLinePath: repo.finishLine,
    baseRecord: "decisions.md",
  });
  const request = (
    from: ThreadId,
    gitReview: Record<string, unknown>,
    inEnvironment?: EnvironmentId,
  ) => call(from, "delegate_task", { gitReview }, inEnvironment);
  const handOver = (from: ThreadId, targetThreadId: ThreadId, gitReview: Record<string, unknown>) =>
    call(from, "t3_thread_transfer", { action: "hand_over_review", targetThreadId, gitReview });
  const takeBack = (from: ThreadId, targetThreadId: ThreadId) =>
    call(from, "t3_thread_transfer", { action: "take_back_review", targetThreadId });
  const reviewerOf = (result: McpSchema.CallToolResult) =>
    worker.drain().pipe(Effect.as(succeed<{ childThreadId: ThreadId }>(result).childThreadId));

  const answered = new Set<ProviderTurnId>();
  const turnIdOf = ({ turn }: McpToolkitSupport.ScriptedStartedTurn) =>
    ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  /** Ends the reviewer's next turn with this answer and waits until its task records it. */
  const answer = Effect.fn("answer")(function* (reviewThreadId: ThreadId, text: string) {
    const isNext = (id: ProviderTurnId) =>
      !answered.has(id) &&
      turns.some((started) => started.turn.threadId === reviewThreadId && turnIdOf(started) === id);
    yield* orchestrator.streamStoredEventsFrom({ threadId: reviewThreadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          isNext(event.payload.id),
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const next = turns.find((started) => isNext(turnIdOf(started)))!;
    const { turn, events } = next;
    const providerTurnId = turnIdOf(next);
    answered.add(providerTurnId);
    // Answers are recorded one after another, never in the same instant.
    yield* TestClock.adjust("1 second");
    const afterSequence = yield* eventSink.latestSequence();
    const recorded = yield* eventSink.stream({ afterSequence }).pipe(
      Stream.map((stored): OrchestrationV2DomainEvent => stored.event),
      Stream.filter(
        (event) =>
          event.type === "subagent.updated" &&
          event.payload.childThreadId === reviewThreadId &&
          event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    const now = yield* DateTime.now;
    const messageId = MessageId.make(`answer:${providerTurnId}`);
    yield* Queue.offerAll(events, [
      {
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId: reviewThreadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: TurnItemId.make(`answer:${providerTurnId}`),
          threadId: reviewThreadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          providerThreadId: turn.providerThread.id,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 101,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        },
      },
      {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
    yield* Fiber.join(recorded);
  });

  /** What the thread that asked for a review reads as its result. */
  const resultOf = Effect.fn("resultOf")(function* (parent: ThreadId, reviewThreadId: ThreadId) {
    const { subagents } = yield* orchestrator.getThreadProjection(parent);
    return subagents.findLast((task) => task.childThreadId === reviewThreadId)?.result ?? "";
  });

  const userWrites = Effect.fn("userWrites")(function* (threadId: ThreadId) {
    yield* TestClock.adjust("1 second");
    yield* dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId,
      messageId: MessageId.make(`message:${threadId}:go-on`),
      text: "Go on.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...byUser,
    });
    yield* TestClock.adjust("1 second");
  });

  return {
    ...repo,
    resultOf,
    userWrites,
    orchestrator,
    drain: worker.drain(),
    dispatch,
    commandId,
    call,
    succeed,
    refusalOf,
    createThread,
    startWorker,
    launch,
    reviewOf,
    request,
    handOver,
    takeBack,
    reviewerOf,
    answer,
  };
});

const makeLayer = (
  turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
  settings?: { readonly proposalReviewPolicy?: "fresh-context" },
) =>
  Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "review-handoff",
        environmentDescriptor: descriptorOf(environmentId, "Review Handoff"),
        ...(settings === undefined ? {} : { settings }),
        runEffectWorker: true,
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: modelSelection.model,
            cwd: process.cwd(),
            capabilities: CodexProviderCapabilities,
            turns,
          }),
        ]),
        providerRegistry: ProviderRegistryMock.layer([
          {
            instanceId,
            driver,
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-23T00:00:00.000Z",
            models: [
              { slug: modelSelection.model, name: "Test", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
          },
        ]),
      }),
    ),
  );

const inWorld = <A, E, R>(
  body: (world: Effect.Success<ReturnType<typeof makeWorld>>) => Effect.Effect<A, E, R>,
  settings?: { readonly proposalReviewPolicy?: "fresh-context" },
) =>
  Effect.suspend(() => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return makeWorld(turns).pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(makeLayer(turns, settings)),
    );
  });

const rethink = "stop and rethink the whole task";
const premiseCheck = [
  "## Premise check",
  "Assumed: the guard belongs in the caller.",
  "Alternative: the guard belongs where the run is created.",
  "Why stay/pivot: a send that starts later skipped the caller.",
  "",
].join("\n");

it.effect("lets a successor finish its predecessor's review, with only the rounds left", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const slice = yield* world.startWorker("slice");
      const review = world.reviewOf(slice);
      const first = yield* world.reviewerOf(yield* world.request(coordinator, review));
      const successor = yield* world.launch(coordinator, "Successor");

      const link = `t3-thread://v2/${environmentId}/${coordinator}`;
      const claimed = { ...review, baseRecord: `handed over by ${link}` };
      assert.include(
        world.refusalOf(yield* world.request(successor, claimed)),
        "outside this thread's workspace roots",
      );

      world.succeed(yield* world.handOver(coordinator, successor, review));
      const status = world.succeed<{ reviews: ReadonlyArray<{ gitReview: object }> }>(
        yield* world.call(successor, "t3_thread_transfer", { action: "status" }),
      );
      const inherited = { ...status.reviews[0]!.gitReview, baseRecord: "decisions.md" };
      assert.include(world.refusalOf(yield* world.request(successor, inherited)), first);

      yield* world.answer(first, "The guard is missing.\n\nVERDICT: REJECT");
      assert.include(
        world.refusalOf(yield* world.request(successor, inherited)),
        "request round 2 with `priorReview`",
      );

      const second = { ...inherited, round: 2, priorReview: first };
      const both = yield* Effect.all(
        [world.request(successor, second), world.request(successor, second)],
        { concurrency: "unbounded" },
      );
      const [started, duplicate] = both.toSorted((a, b) => Number(a.isError) - Number(b.isError));
      assert.include(world.refusalOf(duplicate!), "still running");
      const reviewer = yield* world.reviewerOf(started!);

      const { thread, messages } = yield* world.orchestrator.getThreadProjection(reviewer);
      const brief = messages[0]!.text;
      for (const line of [
        "BRIEF_SOURCE: server-assembled",
        `BASE_SHA: ${world.baseSha}`,
        `HEAD_SHA: ${slice.head}`,
        "REVIEW_ROUND: 2 of 2",
        `PRIOR_VERDICTS: round 1 REJECT at ${slice.head} (thread ${first})`,
      ])
        assert.include(brief, `${line}\n`);
      const holder = yield* world.orchestrator.getThreadProjection(successor);
      assert.deepEqual(
        [thread.lineage.parentThreadId, thread.worktreePath, thread.runtimeMode],
        [successor, holder.thread.worktreePath, holder.thread.runtimeMode],
      );
      // The reviewer is as blind to the predecessor as the predecessor's own reviewer was.
      assert.include(
        world.refusalOf(yield* world.call(reviewer, "t3_thread_read", { threadId: coordinator })),
        "Blind review",
      );

      yield* world.answer(reviewer, "Close.\n\nVERDICT: ACCEPT WITH CHANGES");
      assert.include(
        world.refusalOf(yield* world.request(successor, second)),
        "Both review rounds",
      );
      const next = yield* world.launch(successor, "Second successor");
      assert.include(
        world.refusalOf(yield* world.handOver(successor, next, second)),
        "none is left",
      );
      world.succeed(yield* world.takeBack(coordinator, successor));
      const copiedLine = NodePath.join(world.project, "COPY.md");
      NodeFS.copyFileSync(world.finishLine, copiedLine);
      for (const again of [review, { ...review, finishLinePath: copiedLine }])
        assert.include(
          world.refusalOf(yield* world.handOver(coordinator, successor, again)),
          "none is left",
        );
    }),
  ),
);

it.effect("refuses every review the server did not record as handed to this thread", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const slice = yield* world.startWorker("slice");
      const sibling = yield* world.startWorker("sibling");
      const review = world.reviewOf(slice);
      const successor = yield* world.launch(coordinator, "Successor");
      const outside = "outside this thread's workspace roots";
      const refused = Effect.fn("refused")(function* <E, R>(
        reason: string,
        attempt: Effect.Effect<McpSchema.CallToolResult, E, R>,
      ) {
        assert.include(world.refusalOf(yield* attempt), reason);
      });

      const unrelated = yield* world.createThread(ThreadId.make("thread:unrelated"));
      const launchedFrom = { threadId: coordinator };
      const elsewhere = yield* world.createThread(ThreadId.make("thread:elsewhere"), {
        projectId: otherProjectId,
        launchedFrom,
      });
      const remote = yield* world.createThread(ThreadId.make("thread:remote"), {
        launchedFrom: { ...launchedFrom, environmentId: EnvironmentId.make("environment:other") },
      });
      for (const [target, reason] of [
        [unrelated, "does not continue this one"],
        [remote, "does not continue this one"],
        [elsewhere, "same project"],
      ] as const) {
        yield* refused(reason, world.handOver(coordinator, target, review));
        yield* refused(outside, world.request(target, review));
      }
      const ownSuccessor = yield* world.launch(successor, "Not holding it");
      yield* refused(outside, world.handOver(successor, ownSuccessor, review));
      yield* refused(
        "acts for the calling thread",
        world.call(successor, "t3_thread_transfer", {
          action: "hand_over_review",
          threadId: coordinator,
          targetThreadId: successor,
          gitReview: review,
        }),
      );

      yield* refused(
        "acts as the calling thread, which is here",
        world.call(coordinator, "t3_thread_transfer", {
          action: "hand_over_review",
          environmentId: "environment:other",
          targetThreadId: successor,
          gitReview: review,
        }),
      );

      world.succeed(yield* world.handOver(coordinator, successor, review));
      yield* refused(outside, world.request(successor, world.reviewOf(sibling)));
      yield* refused(
        "another project or environment",
        world.request(successor, review, EnvironmentId.make("environment:other")),
      );
      yield* refused(
        "range starts at",
        world.request(successor, { ...review, baseSha: slice.first }),
      );
      const otherLine = NodePath.join(world.project, "OTHER.md");
      NodeFS.writeFileSync(otherLine, "# Finish line\n");
      yield* refused(
        "another finish line",
        world.request(successor, { ...review, finishLinePath: otherLine }),
      );
      NodeFS.writeFileSync(world.finishLine, "# Easier finish line\n");
      yield* refused("changed after the handover", world.request(successor, review));
      NodeFS.writeFileSync(world.finishLine, "# Finish line\n");
      const moved = world.commit(slice.dir, "third");
      yield* refused("the checkout moved", world.request(successor, { ...review, headSha: moved }));
      git(slice.dir, "reset", "--hard", slice.head);

      const replacement = yield* world.launch(coordinator, "Replacement");
      const copied = { ...review, finishLinePath: otherLine };
      world.succeed(yield* world.handOver(coordinator, replacement, copied));
      yield* refused(outside, world.request(successor, review));
      world.succeed(yield* world.takeBack(coordinator, replacement));
      yield* refused(outside, world.request(replacement, copied));

      // Taken back, it is an ordinary direct review again; cancelled without a verdict, it spends no round.
      const cancelled = world.succeed<{ taskId: string }>(
        yield* world.request(coordinator, review),
      );
      world.succeed(yield* world.call(coordinator, "task_cancel", { taskId: cancelled.taskId }));
      yield* world.drain;
      const roundsUsedIn = (result: McpSchema.CallToolResult) =>
        world.succeed<{ reviews: ReadonlyArray<{ roundsUsed: number }> }>(result).reviews[0]!
          .roundsUsed;
      assert.equal(roundsUsedIn(yield* world.handOver(coordinator, successor, review)), 0);

      // A round this server never saw still counts once declared, however often the review moves.
      const second = { ...review, round: 2, priorReview: "thread:earlier-review" };
      assert.equal(roundsUsedIn(yield* world.handOver(coordinator, successor, second)), 1);
      yield* refused("request round 2", world.request(successor, review));
      world.succeed(yield* world.takeBack(coordinator, successor));
      assert.equal(roundsUsedIn(yield* world.handOver(coordinator, successor, review)), 1);
      yield* refused(
        "must be the one handed over: thread:earlier-review",
        world.request(successor, { ...second, priorReview: "thread:kinder-review" }),
      );

      yield* world.dispatch({
        type: "thread.delete",
        commandId: world.commandId(),
        threadId: slice.threadId,
      });
      yield* refused("stale", world.request(successor, review));

      for (const threadId of [successor, ownSuccessor, replacement, unrelated, elsewhere, remote])
        assert.deepEqual((yield* world.orchestrator.getThreadProjection(threadId)).subagents, []);
    }),
  ),
);

it.effect("binds the thread that handed a review over to its holder, running round and cap", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const slice = yield* world.startWorker("slice");
      const review = world.reviewOf(slice);
      const successor = yield* world.launch(coordinator, "Successor");
      const copy = NodePath.join(world.project, "COPY.md");
      NodeFS.copyFileSync(world.finishLine, copy);
      const { finishLinePath: _, ...range } = review;
      const sameCommits = [
        review,
        { ...review, finishLinePath: copy },
        { ...range, pickupPath: copy },
        { ...review, baseSha: slice.first },
      ];
      const refusedHowever = Effect.fn("refusedHowever")(function* (reason: string, round = {}) {
        for (const asked of sameCommits)
          assert.include(
            world.refusalOf(yield* world.request(coordinator, { ...asked, ...round })),
            reason,
          );
      });

      // The checkout is this thread's own, which does not keep the review with it once it moved on.
      const resident = yield* world.createThread(ThreadId.make("thread:resident"), {
        launchedFrom: { threadId: coordinator },
        worktreePath: slice.dir,
      });
      const heir = yield* world.launch(resident, "Heir");
      world.succeed(yield* world.handOver(coordinator, resident, review));
      world.succeed(yield* world.handOver(coordinator, successor, review));
      const held = `Thread ${successor} holds this review now`;
      yield* refusedHowever(held);
      assert.include(world.refusalOf(yield* world.request(resident, review)), held);
      assert.include(world.refusalOf(yield* world.handOver(resident, heir, review)), held);

      const first = yield* world.reviewerOf(yield* world.request(successor, review));
      world.succeed(yield* world.takeBack(coordinator, successor));
      yield* refusedHowever(`still running in thread ${first}`);

      yield* world.answer(first, "The guard is missing.\n\nVERDICT: REJECT");
      yield* refusedHowever("request round 2 with `priorReview`");
      const kinder = { round: 2, priorReview: "thread:kinder-review" };
      const second = yield* world.reviewerOf(
        yield* world.request(coordinator, { ...review, ...kinder }),
      );
      assert.include(
        (yield* world.orchestrator.getThreadProjection(second)).messages[0]!.text,
        `PRIOR_VERDICTS: round 1 REJECT at ${slice.head} (thread ${first})\n`,
      );
      yield* world.answer(second, "Still missing.\n\nVERDICT: REJECT");
      yield* refusedHowever("Both review rounds", kinder);
    }),
  ),
);

it.effect("runs a direct review one at a time, and caps only its own slice", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const slice = yield* world.startWorker("slice");
      const review = world.reviewOf(slice);
      const copy = NodePath.join(world.project, "COPY.md");
      NodeFS.copyFileSync(world.finishLine, copy);
      const both = yield* Effect.all(
        [
          world.request(coordinator, review),
          world.request(coordinator, { ...review, finishLinePath: copy }),
        ],
        { concurrency: "unbounded" },
      );
      const [started, duplicate] = both.toSorted((a, b) => Number(a.isError) - Number(b.isError));
      assert.include(world.refusalOf(duplicate!), "still running");
      const first = yield* world.reviewerOf(started!);
      const { finishLinePath } = both[0] === started ? review : { finishLinePath: copy };
      const own = { ...review, finishLinePath };
      const send = (threadId: ThreadId) =>
        world.call(coordinator, "t3_thread_send", { threadId, message: "Check it again." });
      const closed = "a message cannot start it again";
      // A reviewer that gave no verdict can be asked for it, and what it then says is the round's.
      yield* world.answer(first, "The checkout was locked.");
      yield* world.reviewerOf(yield* send(first));
      yield* world.answer(first, "The guard is missing.\n\nVERDICT: REJECT");
      assert.include(world.refusalOf(yield* send(first)), closed);
      assert.include(world.refusalOf(yield* world.request(coordinator, own)), "request round 2");
      const second = { ...own, round: 2, priorReview: first };
      const reviewer = yield* world.reviewerOf(yield* world.request(coordinator, second));
      assert.notInclude(yield* world.resultOf(coordinator, first), rethink);
      yield* world.answer(reviewer, "Still missing.\n\nVERDICT: ACCEPT WITH CHANGES");
      assert.include(yield* world.resultOf(coordinator, reviewer), rethink);
      assert.include(world.refusalOf(yield* world.request(coordinator, second)), rethink);
      for (const spent of [first, reviewer])
        assert.include(world.refusalOf(yield* send(spent)), closed);
      const plain = { role: "general", task: "Check my fix and return ACCEPT or REJECT." };
      assert.include(
        world.refusalOf(yield* world.call(coordinator, "delegate_task", plain)),
        "require structured `gitReview`",
      );
      const tests = { role: "test", task: "Run the parser tests covering ACCEPT and REJECT." };
      world.succeed(yield* world.call(coordinator, "delegate_task", tests));

      // Another finish line goes on by itself, once it says what was reconsidered.
      const next = NodePath.join(world.project, "NEXT.md");
      const restarted = { ...review, finishLinePath: next };
      NodeFS.writeFileSync(next, "# Finish line\n");
      assert.include(world.refusalOf(yield* world.request(coordinator, restarted)), rethink);
      NodeFS.writeFileSync(next, `# Finish line\n${premiseCheck}`);
      const third = yield* world.reviewerOf(yield* world.request(coordinator, restarted));
      const { messages } = yield* world.orchestrator.getThreadProjection(third);
      assert.include(messages[0]!.text, "First judge its `## Premise check`");
      yield* world.answer(third, "Fixed.\n\nVERDICT: ACCEPT");

      // A merge of main starts from another base: that review is a new one, not a third round.
      git(world.project, "commit", "--allow-empty", "-m", "main moved");
      git(slice.dir, "merge", "--no-edit", "main");
      const merged = {
        ...own,
        baseSha: git(world.project, "rev-parse", "HEAD"),
        headSha: git(slice.dir, "rev-parse", "HEAD"),
      };
      yield* world.reviewerOf(yield* world.request(coordinator, merged));

      // Its first round may have been a task written by hand, and an acceptance uses no round.
      const other = world.reviewOf(yield* world.startWorker("other"));
      const byHand = { ...other, round: 2, priorReview: "thread:by-hand" };
      const accepted = yield* world.reviewerOf(yield* world.request(coordinator, byHand));
      yield* world.answer(accepted, "Good.\n\nVERDICT: ACCEPT");
      assert.include(world.refusalOf(yield* send(accepted)), closed);
      yield* world.reviewerOf(yield* world.request(coordinator, other));

      // The user wrote between these two rounds, so the second is the first of a new count.
      const talked = world.reviewOf(yield* world.startWorker("talked"));
      const early = yield* world.reviewerOf(yield* world.request(coordinator, talked));
      yield* world.answer(early, "Missing.\n\nVERDICT: REJECT");
      yield* world.userWrites(coordinator);
      assert.include(world.refusalOf(yield* send(early)), closed);
      const later = yield* world.reviewerOf(
        yield* world.request(coordinator, { ...talked, round: 2, priorReview: early }),
      );
      yield* world.answer(later, "Still missing.\n\nVERDICT: REJECT");
      assert.notInclude(yield* world.resultOf(coordinator, later), rethink);
      // Both rounds of a finish line belong to the one rethink it states.
      const fresh = { ...talked, finishLinePath: next };
      const stopped = world.succeed<{ taskId: string }>(yield* world.request(coordinator, fresh));
      world.succeed(yield* world.call(coordinator, "task_cancel", { taskId: stopped.taskId }));
      yield* world.drain;
      yield* TestClock.adjust("1 second");
      const one = yield* world.reviewerOf(yield* world.request(coordinator, fresh));
      yield* world.answer(one, "I ran out of time.");
      yield* world.reviewerOf(yield* send(one));
      yield* world.answer(one, "Close.\n\nVERDICT: REJECT");
      assert.notInclude(yield* world.resultOf(coordinator, one), rethink);
      const two = yield* world.reviewerOf(
        yield* world.request(coordinator, { ...fresh, round: 2, priorReview: one }),
      );
      yield* world.answer(two, "Closer.\n\nVERDICT: REJECT");
      assert.include(yield* world.resultOf(coordinator, two), rethink);
      const copied = NodePath.join(world.project, "NEXT-COPY.md");
      NodeFS.copyFileSync(next, copied);
      const repeated = { ...talked, finishLinePath: copied };
      assert.include(world.refusalOf(yield* world.request(coordinator, repeated)), rethink);
    }),
  ),
);

it.effect("keeps the cited review and the reviewer's blindness through every holder", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const { threadId: manager } = yield* world.startWorker("manager");
      const { threadId: lead } = yield* world.startWorker("lead", manager);
      const slice = world.reviewOf(yield* world.startWorker("slice", lead));
      const second = { ...slice, round: 2, priorReview: "thread:earlier-review" };
      const b = yield* world.launch(lead, "B");
      const c = yield* world.launch(b, "C");
      const d = yield* world.launch(c, "D");
      world.succeed(yield* world.handOver(lead, b, second));
      assert.include(
        world.refusalOf(
          yield* world.handOver(b, c, { ...second, priorReview: "thread:kinder-review" }),
        ),
        "must be the one handed over: thread:earlier-review",
      );
      world.succeed(yield* world.handOver(b, c, slice));
      const { reviews } = world.succeed<{
        reviews: ReadonlyArray<{ roundsUsed: number; gitReview: { priorReview?: string } }>;
      }>(yield* world.handOver(c, d, slice));
      assert.deepEqual(
        [reviews[0]!.roundsUsed, reviews[0]!.gitReview.priorReview],
        [1, "thread:earlier-review"],
      );

      const reviewer = yield* world.reviewerOf(yield* world.request(d, second));
      for (const threadId of [c, b, lead, manager, coordinator])
        assert.include(
          world.refusalOf(yield* world.call(reviewer, "t3_thread_read", { threadId })),
          "Blind review",
          threadId,
        );

      const other = world.reviewOf(yield* world.startWorker("other", lead));
      const x = yield* world.launch(lead, "X");
      const y = yield* world.launch(x, "Y");
      world.succeed(yield* world.handOver(lead, x, other));
      world.succeed(yield* world.handOver(x, y, other));
      const statusOf = (reader: ThreadId) =>
        Effect.map(
          world.call(reader, "t3_thread_transfer", { action: "status", threadId: y }),
          (result) => world.succeed<{ reviews?: ReadonlyArray<object> }>(result).reviews?.length,
        );
      assert.deepEqual([yield* statusOf(d), yield* statusOf(reviewer)], [1, undefined]);
    }),
  ),
);

it.effect("asks for a rethink after two plain reviews, whatever their role, and stops at six", () =>
  inWorld((world) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const unborn = NodePath.join(world.root, "unborn");
      NodeFS.mkdirSync(unborn);
      git(unborn, "init", "-b", "main");
      yield* sql`UPDATE projection_projects SET workspace_root = ${unborn} WHERE project_id = ${otherProjectId}`;
      const author = yield* world.createThread(ThreadId.make("thread:author"), {
        projectId: otherProjectId,
      });
      const verdict = "Check the file and return ACCEPT or REJECT.";
      const ask = (role: string, task = verdict) =>
        world.call(author, "delegate_task", { role, task });
      const send = (threadId: ThreadId, extra: Record<string, unknown> = {}) =>
        world.call(author, "t3_thread_send", { threadId, message: "Check it again.", ...extra });
      const closed = "a message cannot start it again";
      const reject = Effect.fn("reject")(function* (started: McpSchema.CallToolResult) {
        const reviewer = yield* world.reviewerOf(started);
        yield* world.answer(reviewer, "Still broken.\n\nVERDICT: REJECT");
        return yield* world.resultOf(author, reviewer);
      });

      const first = yield* world.reviewerOf(yield* ask("general"));
      const { thread } = yield* world.orchestrator.getThreadProjection(first);
      assert.equal(thread.lineage.delegatedRole, "review");
      yield* world.answer(first, "A guard is missing.\n\nVERDICT: REJECT");
      assert.notInclude(yield* world.resultOf(author, first), rethink);
      const second = yield* world.reviewerOf(yield* ask("review", "/check the file again."));
      assert.include(world.refusalOf(yield* ask("research")), "still running");
      assert.include(world.refusalOf(yield* send(first)), closed);
      for (const startsTurn of [{ mode: "queue" }, { freshContext: true }])
        assert.include(world.refusalOf(yield* send(second, startsTurn)), "still working");
      yield* world.answer(second, "Still missing.\n\nVERDICT: ACCEPT WITH CHANGES");
      assert.include(yield* world.resultOf(author, second), rethink);
      // The reviewer's own thread lacks the instruction, so reading it there delivers nothing.
      world.succeed(yield* world.call(author, "t3_thread_read", { threadId: second, limit: 20 }));
      const { subagents } = yield* world.orchestrator.getThreadProjection(author);
      const { completionDelivery } = subagents.find((task) => task.childThreadId === second)!;
      assert.notEqual(completionDelivery?.state, "acknowledged");

      for (const role of ["general", "review", "research"])
        assert.include(world.refusalOf(yield* ask(role)), rethink);
      assert.include(world.refusalOf(yield* send(second)), closed);
      world.succeed(yield* ask("implementation", `Make the gate ask:\n${PLAIN_REVIEW_FORMAT}`));
      world.succeed(yield* ask("general", "Summarize the file."));

      const reconsidered = `${verdict}\n\n${premiseCheck}`;
      const again = reconsidered.replace("the caller", "the wrapper");
      const stated = yield* world.reviewerOf(yield* ask("general", reconsidered));
      yield* world.answer(stated, "Still broken.\n\nVERDICT: REJECT");
      assert.notInclude(yield* world.resultOf(author, stated), rethink);
      assert.include(yield* reject(yield* ask("general")), rethink);
      for (const repeated of [verdict, `${reconsidered}Please look again.`])
        assert.include(world.refusalOf(yield* ask("general", repeated)), rethink);
      yield* reject(yield* ask("general", again));
      const limit = "take the open findings to the user";
      assert.include(yield* reject(yield* ask("general")), limit);
      assert.include(world.refusalOf(yield* ask("general", reconsidered)), limit);

      yield* world.userWrites(author);
      const quiet = yield* world.reviewerOf(yield* ask("general"));
      yield* world.answer(quiet, "I ran out of time.");
      yield* world.reviewerOf(yield* send(quiet));
      yield* world.answer(quiet, "Still broken.\n\nVERDICT: REJECT");
      // Only the user can start an old reviewer again. That is no round, but one runs at a time.
      assert.include(world.refusalOf(yield* send(stated)), closed);
      yield* world.userWrites(stated);
      assert.include(world.refusalOf(yield* ask("general")), "still running");
      yield* world.answer(stated, "Still broken.\n\nVERDICT: REJECT");
      // Without a verdict there was no round: the next review takes its place.
      const mute = yield* world.reviewerOf(yield* ask("general"));
      yield* world.answer(mute, "Please move the guard.");
      assert.notInclude(yield* world.resultOf(author, mute), rethink);
      assert.include(yield* reject(yield* ask("general")), rethink);
    }),
  ),
);

it.effect("applies the 2-round premise rethink and 6-round cap to proposal reviews", () =>
  inWorld(
    (world) =>
      Effect.gen(function* () {
        const write = (name: string, check = "") => {
          const file = NodePath.join(world.project, name);
          NodeFS.writeFileSync(
            file,
            `## Summary\nYou want: safe loops (${name}).\nChanges: cap (${name}).\nDecision: approve ${name}.\n${check}## Observed facts & file paths\nChecked reviewRounds.ts (${name}).\n## Exact change\nUpdate reviewRounds.ts (${name}).\n## Rejected alternatives\nHard stop at 2 (${name}).\n## Not covered\nExternal skills (${name}).\n## Undo / cost\nRevert commit (${name}).\n`,
          );
          return file;
        };
        const ask = (draftPath: string, priorDraftPath?: string) =>
          world.call(coordinator, "delegate_task", {
            proposalReview: {
              draftPath,
              question: "Sound?",
              ...(priorDraftPath ? { priorDraftPath } : {}),
            },
          });
        const run = (d: string, reply: string, prior?: string) =>
          Effect.gen(function* () {
            const rev = yield* world.reviewerOf(yield* ask(d, prior));
            yield* world.answer(rev, reply);
            return yield* world.resultOf(coordinator, rev);
          });
        const ref = (d: string, p?: string) => Effect.map(ask(d, p), world.refusalOf);
        const chk = (w: string) => premiseCheck.replace("the caller", w);
        const limit = "take the open findings to the user";
        const rej = "No.\n\nVERDICT: REJECT";
        const fix = "Fix.\n\nVERDICT: ACCEPT WITH CHANGES";
        const ok = "WHERE_IT_WORKS: BUILT IN | Ok.\n\nVERDICT: ACCEPT";
        // Sequential 6-round lifecycle: A (R1+R2) -> rethink B (R1+R2) -> rethink C (R1+R2) -> cap.
        const [a1, a2] = [write("a1.md"), write("a2.md")];
        assert.notInclude(yield* run(a1, rej), rethink);
        assert.include(yield* run(a2, fix, a1), rethink);
        assert.match(yield* ref(write("a3.md"), a2), /TWO_ROUND_CAP_REACHED.*priorDraftPath/u);
        assert.include(yield* ref(write("b0.md")), rethink);
        const b1 = write("b1.md", premiseCheck);
        const b1Rev = yield* world.reviewerOf(yield* ask(b1));
        const b1Text = (yield* world.orchestrator.getThreadProjection(b1Rev)).messages[0]!.text;
        assert.match(b1Text, /\nRETHINK: [0-9a-f]{16}\n[^]*First judge its `## Premise check`/u);
        yield* world.answer(b1Rev, rej);
        assert.notInclude(yield* world.resultOf(coordinator, b1Rev), rethink);
        assert.include(yield* run(write("b2.md", premiseCheck), rej, b1), rethink);
        assert.include(yield* ref(write("c0.md", premiseCheck)), rethink);
        const [d1, d2] = [write("c1.md", chk("the wrapper")), write("c2.md", chk("the wrapper"))];
        assert.notInclude(yield* run(d1, rej), limit);
        assert.include(yield* run(d2, rej, d1), limit);
        assert.include(yield* ref(write("d1.md", chk("the dispatcher"))), limit);
        assert.include(yield* ref(write("c3.md", chk("the wrapper")), d2), limit);
        // Owner reply unlocks; sibling R2 allowed; unrelated ACCEPT keeps rethink; rethought ACCEPT clears it.
        yield* world.userWrites(coordinator);
        const [p1, s1] = [write("p1.md"), write("s1.md")];
        for (const r of yield* Effect.all([ask(p1), ask(s1)]))
          yield* world.answer(yield* world.reviewerOf(r), fix);
        assert.include(yield* run(write("p2.md"), rej, p1), rethink);
        yield* run(write("s2.md"), ok, s1);
        assert.include(yield* ref(write("u1.md")), rethink);
        yield* run(write("r1.md", chk("the dispatcher")), ok);
        yield* world.reviewerOf(yield* ask(write("e1.md")));
      }),
    { proposalReviewPolicy: "fresh-context" },
  ),
);
