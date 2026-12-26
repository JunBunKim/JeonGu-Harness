import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProposalCard } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TeamSetupProposal } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const now = DateTime.makeUnsafe("2026-12-11T06:00:00.000Z");
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("not used"),
} as unknown as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "proposal-card-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const card = (decision: string): OrchestrationV2ProposalCard => ({
  cardId: "card-1",
  title: "Adopt the gate",
  draftPath: "C:/work/draft.md",
  sha256: "a".repeat(64),
  body: "## Summary\nYou want: x\nChanges: y\nDecision: z\n",
  gate: {
    code: "READY",
    ok: true,
    line: "GATE_STAMP: READY",
    families: ["gemini"],
    reviewThreadIds: [],
    checkedAt: "2026-12-11T06:00:00.000Z",
  },
  decision,
});

/** A thread with two runs, each with a root node and a running provider turn. */
const seed = Effect.fn("seed")(function* (scope: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${scope}`);
  const sessionId = ProviderSessionId.make(`session:${scope}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${scope}`),
    threadId,
    projectId: ProjectId.make("project:proposal-card-record"),
    title: scope,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:session`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: `native:${scope}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  const runs = [];
  for (const ordinal of [1, 2]) {
    const runId = RunId.make(`run:${scope}:${ordinal}`);
    const rootNodeId = NodeId.make(`node:${scope}:${ordinal}`);
    const attemptId = RunAttemptId.make(`attempt:${scope}:${ordinal}`);
    const turnId = ProviderTurnId.make(`provider-turn:${scope}:${ordinal}`);
    yield* projections.apply({
      id: EventId.make(`${scope}:run:${ordinal}`),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:${scope}:${ordinal}`),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:node:${ordinal}`),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:attempt:${ordinal}`),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:turn:${ordinal}`),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: turnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `turn:${scope}:${ordinal}`, strength: "strong" },
        ordinal,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    runs.push({ runId, rootNodeId, turnId });
  }
  let n = 0;
  const record = (
    run: { readonly runId: RunId; readonly rootNodeId: NodeId },
    turnItemId: TurnItemId,
    decision: string,
    nodeId: NodeId = run.rootNodeId,
  ) =>
    orchestrator.dispatch({
      type: "proposal_card.record",
      commandId: CommandId.make(`${scope}:record:${++n}`),
      threadId,
      runId: run.runId,
      nodeId,
      turnItemId,
      card: card(decision),
    });
  const read = (id: TurnItemId) =>
    projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["system_notice"],
        messageRoles: [],
      })
      .pipe(Effect.map((records) => records.turnItems.find((item) => item.id === id)));
  return { threadId, runs, record, read, projections };
});

const causeOf = (error: unknown) => String((error as { cause?: unknown }).cause ?? error);

it.effect("records a proposal card as a completed system notice on the run's root", () =>
  Effect.gen(function* () {
    const { runs, record, read } = yield* seed("pcr-new");
    const id = TurnItemId.make("turn-item:proposal:new");
    yield* record(runs[0]!, id, "pending");
    const item = yield* read(id);
    assert.equal(item?.type, "system_notice");
    if (item?.type !== "system_notice") return;
    assert.equal(item.status, "completed");
    assert.equal(item.runId, runs[0]!.runId);
    assert.equal(item.nodeId, runs[0]!.rootNodeId);
    assert.equal(item.providerTurnId, runs[0]!.turnId);
    assert.equal(item.proposalCard?.decision, "pending");
    assert.equal(item.proposalCard?.sha256, "a".repeat(64));
    // A build without proposal cards shows this text instead of the card.
    assert.match(item.message, /^Proposal for approval: Adopt the gate \(sha256=aaaaaaaaaaaa,/);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("updates a pending card and keeps a decided card decided", () =>
  Effect.gen(function* () {
    const { runs, record, read } = yield* seed("pcr-decide");
    const id = TurnItemId.make("turn-item:proposal:decide");
    yield* record(runs[0]!, id, "pending");
    const first = yield* read(id);
    yield* record(runs[0]!, id, "approved");
    const approved = yield* read(id);
    assert.equal(approved?.type === "system_notice" && approved.proposalCard?.decision, "approved");
    // Same item, same place in the timeline.
    assert.equal(approved?.ordinal, first?.ordinal);
    // A later record cannot reopen or flip a decided card.
    for (const decision of ["pending", "changes_requested"]) {
      const refused = yield* Effect.flip(record(runs[0]!, id, decision));
      assert.match(causeOf(refused), /is already decided/);
    }
    const after = yield* read(id);
    assert.equal(after?.type === "system_notice" && after.proposalCard?.decision, "approved");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a new card that is not on the run's root node", () =>
  Effect.gen(function* () {
    const { runs, record, read } = yield* seed("pcr-root");
    const id = TurnItemId.make("turn-item:proposal:off-root");
    const error = yield* Effect.flip(record(runs[0]!, id, "pending", runs[1]!.rootNodeId));
    assert.match(causeOf(error), /is not the root of run/);
    assert.isUndefined(yield* read(id));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses to turn another item, or another run's card, into this card", () =>
  Effect.gen(function* () {
    const { threadId, runs, record, read, projections } = yield* seed("pcr-existing");
    // A plain system notice that is not a proposal card.
    const noticeId = TurnItemId.make("turn-item:notice:plain");
    yield* projections.apply({
      id: EventId.make("pcr-existing:notice"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: noticeId,
        threadId,
        runId: runs[0]!.runId,
        nodeId: runs[0]!.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Note",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "system_notice",
        message: "A plain notice.",
      },
    });
    const notCard = yield* Effect.flip(record(runs[0]!, noticeId, "approved"));
    assert.match(causeOf(notCard), /is not a proposal card of run/);
    const notice = yield* read(noticeId);
    assert.isTrue(notice?.type === "system_notice" && notice.proposalCard === undefined);

    // A card of run 1 cannot be re-recorded under run 2.
    const cardId = TurnItemId.make("turn-item:proposal:run-1");
    yield* record(runs[0]!, cardId, "pending");
    const otherRun = yield* Effect.flip(record(runs[1]!, cardId, "approved"));
    assert.match(causeOf(otherRun), /is not a proposal card of run/);
    const kept = yield* read(cardId);
    assert.isTrue(kept?.type === "system_notice" && kept.proposalCard?.decision === "pending");
    assert.equal(kept?.runId, runs[0]!.runId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps only the team proposal a person can still answer loaded and holding", () =>
  Effect.gen(function* () {
    const { threadId, runs, projections, record: recordCard } = yield* seed("pcr-team");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    let n = 0;
    const record = (proposalId: string, status: TeamSetupProposal["status"], run = runs[0]!) =>
      orchestrator.dispatch({
        type: "team_setup_proposal.record",
        commandId: CommandId.make(`pcr-team:team:${++n}`),
        threadId,
        runId: run.runId,
        nodeId: run.rootNodeId,
        turnItemId: TurnItemId.make(proposalId),
        proposal: {
          proposalId,
          originatingThreadId: threadId,
          projectId: ProjectId.make("project:proposal-card-record"),
          summary: "One writer with a reviewer",
          beforeSettings: null,
          proposedSettings: {
            version: 1,
            coordinator: { preset: "default" },
            makers: [],
            check: { mode: "scoped_copy", command: "node", args: [], files: ["check.mjs"] },
            reviewer: { enabled: false },
          },
          enforcementBadges: [],
          directDraftWarning: null,
          checkFiles: [],
          expectedRevision: "r1",
          status,
        },
      });
    const loaded = Effect.map(
      projections.getThreadSnapshotWindow(threadId, { rowLimit: 1, userTurnLimit: 1 }),
      ({ projection }) => projection.turnItems.map(({ id }) => id),
    );
    const holds = Effect.map(
      sql<{ readonly hold_key: string }>`SELECT hold_key FROM jeongu_settlement_holds ORDER BY 1`,
      (rows) => rows.map(({ hold_key }) => hold_key),
    );
    yield* record("team-1", "pending");
    yield* record("team-2", "pending", runs[1]!);
    assert.deepEqual(yield* holds, ["team-2"]);
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    const first = turnItems.find((item) => item.id === "team-1");
    const shown = first?.type === "system_notice" ? first.teamSetupProposal : undefined;
    assert.deepInclude(shown, { status: "superseded", supersededByProposalId: "team-2" });
    assert.match(causeOf(yield* Effect.flip(record("team-1", "accepted"))), /already decided/);

    // Everything shown after the cards, so the window reaches back to none of them by itself.
    if (first?.type !== "system_notice") return assert.fail("no first card");
    const { teamSetupProposal: _card, ...plain } = first;
    yield* projections.apply({
      id: EventId.make("pcr-team:newest"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...plain,
        id: TurnItemId.make("newest"),
        runId: runs[1]!.runId,
        nodeId: runs[1]!.rootNodeId,
        ordinal: 3_000_000,
      },
    });
    assert.deepEqual(yield* loaded, ["team-2", "newest"]);
    yield* record("team-2", "accepted", runs[1]!);
    assert.deepEqual(yield* loaded, ["newest"]);
    assert.isEmpty(yield* holds);

    // Rewinding a turn takes its card away, so only another turn's card still holds the thread.
    yield* recordCard(runs[0]!, TurnItemId.make("other-turn"), "pending");
    yield* record("team-3", "pending", runs[1]!);
    assert.deepEqual(yield* holds, ["card-1", "team-3"]);
    const { runs: stored } = yield* projections.getThreadRecords(threadId, ["runs", "turnItems"]);
    const rewound = stored.find(({ id }) => id === runs[1]!.runId)!;
    yield* projections.apply({
      id: EventId.make("pcr-team:rewind"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...rewound, status: "rolled_back" },
    });
    assert.deepEqual(yield* holds, ["card-1"]);
  }).pipe(Effect.provide(layerTest)),
);
