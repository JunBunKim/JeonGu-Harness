// oxlint-disable effecttsgo/node-builtin-import -- drafts are written and edited on disk as an agent would.
// Finish line Item 3 on the server: what `t3_propose` shows, what it refuses before storing
// anything, and how the user's answer is checked live against T3's records.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProposalCard,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { DIRECT_DIRECTIVE, GUARDED_DIRECTIVE } from "../jeongu/JeonGuModeStore.ts";
import * as SettlementHolds from "../jeongu/settlementHolds.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  canonicalSha256,
  checkDraftText,
  splitHashedBody,
  sqlReviewLookup,
} from "../orchestration-v2/ProposalGate.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { restartSteerPrompt } from "../orchestration-v2/restartSteerPrompt.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as Projects from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { extractHumanWaitIntervals } from "../workflows/humanWaitBudget.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProposalCards from "./ProposalCardService.ts";

const THREAD = ThreadId.make("parent");
const RUN = RunId.make("run:1");
const iso = (minute: number, day = 10) =>
  `2026-12-${String(day).padStart(2, "0")}T18:${String(minute).padStart(2, "0")}:00.000Z`;

const SUMMARY_ONLY = `# Proposal: Wire the gate

## Recommendation
Ship it.

## Summary
- **You want:** Proposals that reach you only after another model family accepted them.
- **Changes:** Adds a proposal card that checks T3's own records for the review.
- **Decision:** Reply approve to install the candidate build after its checks pass.
`;

const VALID = SUMMARY_ONLY.replace(
  "## Summary\n",
  `## Observed facts & file paths
\`ProposalCardService.ts\` checks proposal structure before storing cards.
## Exact change
Wire server-side gate validation into \`ProposalCardService.propose\`.
## Rejected alternatives
Client-only checks that callers can bypass.
## Not covered
Historical pre-cutoff lineages and pinned legacy drafts.
## Undo / cost
Revert this commit; zero paid APIs or external spend.

## Summary
`,
);

const shaOf = (text: string) => canonicalSha256(splitHashedBody(text).body);

interface World {
  readonly root: string;
  readonly cards: Ref.Ref<Map<string, OrchestrationV2ProposalCard>>;
  readonly dispatched: Ref.Ref<number>;
  readonly sent: Ref.Ref<Array<string>>;
}

const workspace = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-card-"));
  NodeFS.mkdirSync(NodePath.join(root, "reports"), { recursive: true });
  return root;
};

const insert = (table: string, values: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = yield* sql<{
      readonly name: string;
      readonly type: string;
      readonly notnull: number;
      readonly dflt_value: unknown;
    }>`SELECT name, type, "notnull", dflt_value FROM pragma_table_info(${table})`;
    const row: Record<string, unknown> = {};
    for (const column of columns) {
      if (column.name in values) {
        const value = values[column.name];
        row[column.name] =
          typeof value === "object" && value !== null ? JSON.stringify(value) : value;
      } else if (column.notnull === 1 && column.dflt_value === null) {
        row[column.name] = /INT/i.test(column.type) ? 0 : "x";
      }
    }
    const names = Object.keys(row);
    yield* sql.unsafe(
      `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
      names.map((name) => row[name]),
    );
  });

let childCount = 0;
/** A delegated review child of THREAD for `hash`. The parent runs on Claude. */
const review = (
  hash: string,
  spec: {
    readonly model?: string;
    readonly instance?: string;
    readonly status?: string;
    readonly reply?: string;
    readonly priorHash?: string;
    readonly priorHeaderLabel?: string;
    readonly proposalPath?: string;
    readonly createdAt?: string;
    readonly completedAt?: string;
    readonly taskStatus?: string;
  },
) =>
  Effect.gen(function* () {
    const id = `review-${++childCount}`;
    const tid = `thread:delegated-task:${id}`;
    const createdAt = spec.createdAt ?? iso(10);
    yield* insert("orchestration_v2_projection_threads", {
      thread_id: tid,
      project_id: "project",
      created_at: createdAt,
      updated_at: createdAt,
      payload_json: {
        createdAt,
        lineage: { parentThreadId: THREAD, relationshipToParent: "subagent" },
      },
    });
    yield* insert("orchestration_v2_projection_runs", {
      run_id: `${id}-run`,
      thread_id: tid,
      ordinal: 1,
      status: spec.status ?? "completed",
      requested_at: createdAt,
      payload_json: {
        providerInstanceId: spec.instance ?? "antigravity_jk10",
        requestedAt: createdAt,
        ...(spec.completedAt === undefined ? {} : { completedAt: spec.completedAt }),
        modelSelection: { model: spec.model ?? "gemini-4-neon" },
      },
    });
    const briefLines = [`PROPOSAL_SHA256: ${hash}`];
    if (spec.proposalPath !== undefined) briefLines.push(`PROPOSAL_PATH: ${spec.proposalPath}`);
    if (spec.priorHash !== undefined) {
      briefLines.push(`${spec.priorHeaderLabel ?? "PRIOR_PROPOSAL_SHA256"}: ${spec.priorHash}`);
    }
    briefLines.push("Review it.");
    yield* insert("orchestration_v2_projection_messages", {
      message_id: `${id}-brief`,
      thread_id: tid,
      run_id: `${id}-run`,
      role: "user",
      streaming: 0,
      created_at: createdAt,
      updated_at: createdAt,
      payload_json: { text: briefLines.join("\n") },
    });
    if (spec.reply !== undefined) {
      yield* insert("orchestration_v2_projection_messages", {
        message_id: `${id}-reply`,
        thread_id: tid,
        run_id: `${id}-run`,
        role: "assistant",
        streaming: 0,
        created_at: spec.completedAt ?? iso(11),
        updated_at: spec.completedAt ?? iso(11),
        payload_json: { text: spec.reply },
      });
    }
    if (spec.taskStatus !== undefined) {
      yield* insert("orchestration_v2_projection_subagents", {
        subagent_id: `${id}-task`,
        thread_id: THREAD,
        child_thread_id: tid,
        origin: "app_owned",
        status: spec.taskStatus,
        payload_json: {},
      });
    }
    return tid;
  });

const parentRun = insert("orchestration_v2_projection_runs", {
  run_id: RUN,
  thread_id: THREAD,
  ordinal: 1,
  status: "running",
  requested_at: iso(0),
  payload_json: {
    providerInstanceId: "claudeAgent_2",
    requestedAt: iso(0),
    modelSelection: { model: "claude-opus-5-5" },
  },
});

const cardItem = (turnItemId: string, card: OrchestrationV2ProposalCard): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(turnItemId),
    threadId: THREAD,
    runId: RUN,
    nodeId: "node:1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: "Proposal for approval",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe(iso(20)),
    type: "system_notice",
    message: "Proposal",
    proposalCard: card,
  }) as unknown as OrchestrationV2TurnItem;

const makeWorld = Effect.gen(function* () {
  const root = workspace();
  const cards = yield* Ref.make(new Map<string, OrchestrationV2ProposalCard>());
  const dispatched = yield* Ref.make(0);
  const sent = yield* Ref.make<Array<string>>([]);
  return { root, cards, dispatched, sent } satisfies World;
});

const servicesFor = <R = never>(
  world: World,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
  threadsOverride?: Layer.Layer<Threads.ThreadManagementService, never, R>,
) => {
  // In-file fakes: only the calls the card service makes are implemented.
  const threads = Layer.succeed(Threads.ThreadManagementService, {
    getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId, { activeRunId: RUN })),
    getThreadRecords: ((_threadId: ThreadId, fields: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const cards = yield* Ref.get(world.cards);
        return {
          runs: fields.includes("runs")
            ? [{ id: RUN, rootNodeId: "node:1" } as unknown as OrchestrationV2Run]
            : [],
          turnItems: [...cards].map(([id, card]) => cardItem(id, card)),
        };
      })) as never,
    dispatch: ((command: {
      readonly type: string;
      readonly turnItemId: string;
      readonly card: OrchestrationV2ProposalCard;
    }) =>
      Effect.gen(function* () {
        assert.strictEqual(command.type, "proposal_card.record");
        yield* Ref.update(world.dispatched, (n) => n + 1);
        yield* Ref.update(world.cards, (cards) => {
          const existing = cards.get(command.turnItemId);
          return existing === undefined || existing.decision === "pending"
            ? new Map(cards).set(command.turnItemId, command.card)
            : cards;
        });
        return {};
      })) as never,
    hasAcceptedReceipt: () => Effect.succeed(false),
    sendToThread: ((input: Threads.ThreadManagementSendInput) =>
      Effect.gen(function* () {
        assert.strictEqual(input.createdBy, "user");
        yield* Ref.update(world.sent, (sent) => [...sent, input.text]);
        for (const { turnItemId, ...decision } of input.proposalDecisions ?? []) {
          yield* Ref.update(world.cards, (cards) =>
            new Map(cards).set(turnItemId, { ...cards.get(turnItemId)!, ...decision }),
          );
        }
        return {};
      })) as never,
  } satisfies Partial<
    Threads.ThreadManagementService["Service"]
  > as unknown as Threads.ThreadManagementService["Service"]);
  const projects = Layer.succeed(Projects.ProjectService, {
    getById: () =>
      Effect.succeedSome({
        id: ProjectId.make("project"),
        workspaceRoot: world.root,
      } as unknown as Project),
  } satisfies Partial<
    Projects.ProjectService["Service"]
  > as unknown as Projects.ProjectService["Service"]);
  return ProposalCards.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadsOverride ?? threads,
        projects,
        ServerSettings.layerTest(settings),
        SecureRandom.layerWebCrypto,
        NodeServices.layer,
      ),
    ),
  );
};

/** Delivers an answer through the real orchestrator, as `sendToThread` does. */
const sendThrough =
  (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  ({ projectId: _projectId, mode: _mode, ...message }: Threads.ThreadManagementSendInput) =>
    orchestrator.dispatch({
      ...message,
      type: "message.dispatch",
      dispatchMode: { type: "queue_after_active" },
    });

const run = <A, E>(
  body: (
    world: World,
  ) => Effect.Effect<A, E, ProposalCards.ProposalCardService | SqlClient.SqlClient>,
  settings?: Parameters<typeof ServerSettings.layerTest>[0],
  database: typeof Sqlite.layerMemory | typeof layerReaderDatabase = Sqlite.layerMemory,
) =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* parentRun;
    return yield* body(world).pipe(Effect.provide(servicesFor(world, settings)));
  }).pipe(Effect.provide(database));

const writeDraft = (world: World, name: string, text: string) => {
  const file = NodePath.join(world.root, "reports", name);
  NodeFS.writeFileSync(file, text);
  return file;
};

const propose = (world: World, name: string, text = VALID) =>
  Effect.gen(function* () {
    const service = yield* ProposalCards.ProposalCardService;
    return yield* service.propose({ draftPath: writeDraft(world, name, text) }, THREAD);
  });

const refusalAt = (draftPath: string) =>
  Effect.flatMap(ProposalCards.ProposalCardService, (s) => s.propose({ draftPath }, THREAD)).pipe(
    Effect.as("shown"),
    Effect.catchTags({
      ProposalDraftError: (e) => Effect.succeed(e.code),
      ProposalProposeError: (e) => Effect.succeed(e.code),
    }),
  );

const proposeRefusal = (world: World, name: string, text = VALID) =>
  refusalAt(writeDraft(world, name, text));

const answer = (
  turnItemId: string,
  reply: "approve" | "request_changes" | "close",
  allowUnreviewed?: boolean,
  commandId?: string,
  threadId = THREAD,
) =>
  Effect.gen(function* () {
    const service = yield* ProposalCards.ProposalCardService;
    return yield* service
      .answer({
        threadId,
        turnItemId: TurnItemId.make(turnItemId),
        answer: reply,
        ...(allowUnreviewed === undefined ? {} : { allowUnreviewed }),
        ...(commandId === undefined ? {} : { commandId: CommandId.make(commandId) }),
      })
      .pipe(
        Effect.as("ok"),
        Effect.catchTags({
          ProposalCardAnswerError: (error) =>
            Effect.succeed(
              error.detail ??
                `${error.reason}${error.gateCode === undefined ? "" : `:${error.gateCode}`}`,
            ),
        }),
      );
  });

const refresh = (turnItemId: string) =>
  Effect.gen(function* () {
    const service = yield* ProposalCards.ProposalCardService;
    return yield* service.refresh({ threadId: THREAD, turnItemId: TurnItemId.make(turnItemId) });
  });

/** The review child `reviewThreadId` finishes and replies `reply`. */
const finishReview = (reviewThreadId: string, reply: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = reviewThreadId.slice("thread:delegated-task:".length);
    yield* sql.unsafe(`UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?`, [
      "completed",
      `${id}-run`,
    ]);
    yield* insert("orchestration_v2_projection_messages", {
      message_id: `${id}-reply`,
      thread_id: reviewThreadId,
      run_id: `${id}-run`,
      role: "assistant",
      streaming: 0,
      created_at: iso(11),
      updated_at: iso(11),
      payload_json: { text: reply },
    });
  });

const cardOf = (world: World, turnItemId: string) =>
  Ref.get(world.cards).pipe(Effect.map((cards) => cards.get(turnItemId)!));

describe("t3_propose cards", () => {
  it.effect.each([
    ["unreviewed", () => Effect.void, "NO_REVIEW"],
    [
      "same family",
      () =>
        review(shaOf(VALID), {
          model: "claude-fable-5-2",
          instance: "claudeAgent_2",
          reply: "VERDICT: ACCEPT",
        }),
      "SAME_FAMILY",
    ],
    [
      "Antigravity third-party Claude",
      () => review(shaOf(VALID), { model: "claude-sonnet-5-5", reply: "VERDICT: ACCEPT" }),
      "SAME_FAMILY",
    ],
    ["running", () => review(shaOf(VALID), { status: "running" }), "REVIEW_RUNNING"],
    [
      "accepted with child work open",
      () => review(shaOf(VALID), { reply: "VERDICT: ACCEPT", taskStatus: "waiting" }),
      "REVIEW_RUNNING",
    ],
    [
      "changes",
      () => review(shaOf(VALID), { reply: "VERDICT: ACCEPT WITH CHANGES" }),
      "CHANGES_NEED_CONFIRMATION",
    ],
    ["rejected", () => review(shaOf(VALID), { reply: "VERDICT: REJECT" }), "REVIEW_REJECTED"],
    ["missing verdict", () => review(shaOf(VALID), { status: "failed" }), "MISSING_VERDICT_LINE"],
  ] as const)("3a: %s refuses to persist a card pre-persist", ([, setup, code]) =>
    run((world) =>
      Effect.gen(function* () {
        yield* setup();
        assert.strictEqual(yield* proposeRefusal(world, "draft.md"), code);
        assert.strictEqual(yield* Ref.get(world.dispatched), 0);
        assert.strictEqual((yield* Ref.get(world.cards)).size, 0);
      }),
    ),
  );

  it.effect("3d: summary ceiling accepts <= 4 KiB and refuses > 4 KiB pre-persist", () =>
    run((world) =>
      Effect.gen(function* () {
        const base = VALID.slice(VALID.indexOf("## Summary\n") + 11).trim();
        const pad = 4096 - Buffer.byteLength(base, "utf8") - 1;
        const ok = `${VALID.trimEnd()}\n${"a".repeat(pad)}\n`;
        const big = `${VALID.trimEnd()}\n${"a".repeat(pad - 2)}éé\n`;
        yield* review(shaOf(ok), { reply: "VERDICT: ACCEPT" });
        yield* review(shaOf(big), { reply: "VERDICT: ACCEPT" });
        assert.strictEqual((yield* propose(world, "ok-4k.md", ok)).gate, "READY");
        const err = yield* propose(world, "big-4k.md", big).pipe(
          Effect.as(""),
          Effect.catchTags({ ProposalProposeError: (e) => Effect.succeed(e.message) }),
        );
        assert.include(err, "SUMMARY_TOO_LARGE");
        assert.include(err, "4096");
        assert.strictEqual(yield* Ref.get(world.dispatched), 1);
      }),
    ),
  );

  it.effect(
    "3e: an accepted cross-family review enables Approve and the answer records the hash and status",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const reviewer = yield* review(shaOf(VALID), { reply: "Good.\nVERDICT: ACCEPT" });
          const shown = yield* propose(world, "draft.md");
          assert.strictEqual(shown.gate, "READY");
          assert.isFalse(shown.approvalLocked);
          const card = yield* cardOf(world, shown.turnItemId);
          assert.deepStrictEqual(card.gate.reviewThreadIds, [reviewer]);
          assert.deepStrictEqual(card.gate.families, ["gemini"]);
          assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
          const decided = yield* cardOf(world, shown.turnItemId);
          assert.strictEqual(decided.decision, "approved");
          assert.isUndefined(decided.approvedWithoutAcceptedReview);
          const [message] = yield* Ref.get(world.sent);
          assert.include(message, `sha256=${shaOf(VALID)}`);
          assert.include(message, "READY by gemini");
        }),
      ),
  );

  it.effect("3e: a two-round in-lineage split is approvable", () =>
    run((world) =>
      Effect.gen(function* () {
        const prior = `${VALID}\nOld wording.\n`;
        yield* review(shaOf(prior), {
          reply: "VERDICT: REJECT",
          createdAt: iso(10, 14),
          completedAt: iso(11, 14),
        });
        const current = `${VALID}\n## Split positions\nRound 1 (${shaOf(prior)}) was rejected; round 2 disagrees.\n`;
        yield* review(shaOf(current), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: REJECT",
          priorHash: shaOf(prior),
          createdAt: iso(15, 14),
          completedAt: iso(16, 14),
        });
        const shown = yield* propose(world, "draft.md", current);
        assert.strictEqual(shown.gate, "SPLIT");
        assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
      }),
    ),
  );

  it.effect("checkOnly reports READY and SPLIT with no running turn and records no card", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* parentRun;
      const idle = Layer.succeed(Threads.ThreadManagementService, {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed(liveThreadShell(id, { activeRunId: null })),
        dispatch: () => Effect.die("checkOnly must not dispatch"),
      } as unknown as Threads.ThreadManagementService["Service"]);
      const split = `${VALID}\n## Split positions\nRound 1 (${shaOf(VALID)}) accepted; round 2 disagrees.\n`;
      yield* review(shaOf(VALID), { reply: "VERDICT: ACCEPT" });
      yield* review(shaOf(split), { reply: "VERDICT: REJECT", priorHash: shaOf(VALID) });
      yield* Effect.gen(function* () {
        const service = yield* ProposalCards.ProposalCardService;
        for (const [text, gate] of [
          [VALID, "READY"],
          [split, "SPLIT"],
        ] as const) {
          const draftPath = writeDraft(world, `${gate}.md`, text);
          const { note, ...checked } = yield* service.propose(
            { draftPath, checkOnly: true },
            THREAD,
          );
          assert.deepStrictEqual(checked, {
            status: "checked",
            sha256: shaOf(text),
            gate,
            approvalLocked: false,
          });
          assert.include(note, "No card");
          assert.strictEqual(yield* refusalAt(draftPath), "NO_ACTIVE_TURN");
        }
      }).pipe(Effect.provide(servicesFor(world, undefined, idle)));
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("checkOnly refuses with the same errors as showing the card", () =>
    run((world) =>
      Effect.gen(function* () {
        const service = yield* ProposalCards.ProposalCardService;
        const noDecision = VALID.replace(/(\*\*Decision:\*\*).*/u, "$1 None.");
        const tooLarge = `${VALID}${"a".repeat(4096)}\n`;
        for (const text of [noDecision, tooLarge]) {
          yield* review(shaOf(text), { reply: "VERDICT: ACCEPT" });
        }
        for (const [code, text] of [
          ["NO_REVIEW", `${VALID}\nUnreviewed.\n`],
          ["MISSING_SUMMARY", "# P\n\nNo summary here at all.\n"],
          ["MISSING_FACTUAL_SCHEMA", SUMMARY_ONLY],
          ["HEADING_AFTER_REVIEW_HISTORY", `${VALID}\n## Review History\n- r1\n## Later\n`],
          ["SUMMARY_TOO_LARGE", tooLarge],
          ["NO_DECISION_REQUIRED", noDecision],
        ] as const) {
          const draftPath = writeDraft(world, `${code}.md`, text);
          const refusal = (checkOnly: boolean) =>
            service.propose({ draftPath, checkOnly }, THREAD).pipe(Effect.flip);
          const checked = yield* refusal(true);
          assert.strictEqual(checked.code, code);
          assert.strictEqual(checked.message, (yield* refusal(false)).message);
        }
        assert.strictEqual(yield* Ref.get(world.dispatched), 0);
      }),
    ),
  );

  it.effect("gate messages and mode directives name no personal script or owner", () =>
    run(() =>
      Effect.gen(function* () {
        const lookup = sqlReviewLookup(yield* SqlClient.SqlClient);
        const messages = [GUARDED_DIRECTIVE, DIRECT_DIRECTIVE];
        const post = { createdAt: iso(10, 14), completedAt: iso(11, 14) };
        const reject = { reply: "VERDICT: REJECT" };
        for (const [code, reviews] of [
          ["NO_REVIEW", []],
          ["REVIEW_REJECTED", [reject]],
          ["CHANGES_NEED_CONFIRMATION", [{ reply: "VERDICT: ACCEPT WITH CHANGES" }]],
          ["MISSING_VERDICT_LINE", [{ status: "failed" }]],
          ["MISSING_VERDICT_LINE", [{ reply: "Looks fine." }]],
          ["TWO_ROUND_CAP_REACHED", Array.from({ length: 3 }, () => ({ ...reject, ...post }))],
          ["READY", [{ reply: "VERDICT: ACCEPT" }]],
        ] as const) {
          const text = `${VALID}\nCase ${messages.length}.\n`;
          for (const spec of reviews) yield* review(shaOf(text), spec);
          const gate = yield* checkDraftText(text, lookup);
          assert.strictEqual(gate.code, code);
          messages.push(gate.line);
        }
        let prior = "";
        for (const round of [1, 2, 3, 4, 5]) {
          const text = `${VALID}\nRound ${round}.\n`;
          yield* review(shaOf(text), { ...reject, ...(prior && { priorHash: prior }) });
          prior = shaOf(text);
        }
        const fiveRounds = yield* checkDraftText(`${VALID}\nRound 5.\n`, lookup);
        assert.strictEqual(fiveRounds.code, "FIVE_ROUND_CAP_REACHED");
        messages.push(fiveRounds.line, (yield* checkDraftText("# P\n", lookup)).line);
        for (const message of messages) assert.notMatch(message, /proposal_gate|\bjbk\b/iu);
      }),
    ),
  );

  it.effect("3e: an out-of-lineage hash citation in Split positions stays locked", () =>
    run((world) =>
      Effect.gen(function* () {
        const unrelated = `${VALID}\nUnrelated proposal.\n`;
        yield* review(shaOf(unrelated), {
          reply: "VERDICT: REJECT",
          createdAt: iso(10, 14),
          completedAt: iso(11, 14),
        });
        const current = `${VALID}\n## Split positions\nCiting unrelated (${shaOf(unrelated)}) does not form a lineage.\n`;
        yield* review(shaOf(current), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: REJECT",
          createdAt: iso(15, 14),
          completedAt: iso(16, 14),
        });
        assert.strictEqual(yield* proposeRefusal(world, "draft.md", current), "REVIEW_REJECTED");
      }),
    ),
  );

  it.effect("3e: post-cutoff Round 3 stays locked with TWO_ROUND_CAP_REACHED", () =>
    run((world) =>
      Effect.gen(function* () {
        const r1 = `${VALID}\nR1.\n`;
        const r2 = `${VALID}\nR2.\n`;
        const r3 = `${VALID}\nR3.\n`;
        yield* review(shaOf(r1), {
          reply: "VERDICT: REJECT",
          createdAt: iso(10, 14),
          completedAt: iso(11, 14),
        });
        yield* review(shaOf(r2), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: ACCEPT WITH CHANGES",
          priorHash: shaOf(r1),
          createdAt: iso(12, 14),
          completedAt: iso(13, 14),
        });
        yield* review(shaOf(r3), {
          reply: "VERDICT: ACCEPT",
          priorHash: shaOf(r2),
          createdAt: iso(14, 14),
          completedAt: iso(15, 14),
        });
        assert.strictEqual(yield* proposeRefusal(world, "r3.md", r3), "TWO_ROUND_CAP_REACHED");
      }),
    ),
  );

  it.effect("3e: BOM draft + CRLF reply + code-fenced decoy verdict reach READY", () =>
    run((world) =>
      Effect.gen(function* () {
        const bomText = `\ufeff${VALID.replaceAll("\n", "\r\n")}`;
        yield* review(shaOf(VALID), {
          reply:
            "Example:\r\n```\r\nVERDICT: REJECT\r\n```\r\nActual verdict:\r\nVERDICT: ACCEPT\r\n",
          createdAt: iso(10, 14),
          completedAt: iso(11, 14),
        });
        const shown = yield* propose(world, "bom.md", bomText);
        assert.strictEqual(shown.gate, "READY");
        assert.isFalse(shown.approvalLocked);
        assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
      }),
    ),
  );

  it.effect("3b/3e: superseded failed retry unlocks READY on propose, refresh, and answer", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* review(shaOf(VALID), {
          status: "failed",
          createdAt: iso(10, 14),
        });
        assert.strictEqual(yield* proposeRefusal(world, "retry.md", VALID), "MISSING_VERDICT_LINE");
        yield* review(shaOf(VALID), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: ACCEPT",
          createdAt: iso(12, 14),
          completedAt: iso(13, 14),
        });
        const shown = yield* propose(world, "retry.md", VALID);
        assert.strictEqual(shown.gate, "READY");
        assert.isFalse(shown.approvalLocked);
        assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
      }),
    ),
  );

  it.effect(
    "3e: Greek casefold-equivalent path connects post-cutoff lineage and blocks Round 3 approval",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const r1 = `${VALID}\nGreek R1.\n`;
          const r2 = `${VALID}\nGreek R2.\n`;
          const r3 = `${VALID}\nGreek R3.\n`;
          const greekDir = NodePath.join(world.root, "reports", "Οσ");
          NodeFS.mkdirSync(greekDir, { recursive: true });
          const r3Path = NodePath.join(greekDir, "Plan.md");
          NodeFS.writeFileSync(r3Path, r3);
          const upperGreekPath = r3Path.replace("Οσ", "ΟΣ").replace("Plan.md", "PLAN.MD");
          yield* review(shaOf(r1), {
            reply: "VERDICT: REJECT",
            proposalPath: upperGreekPath,
            createdAt: iso(10, 14),
            completedAt: iso(11, 14),
          });
          yield* review(shaOf(r2), {
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: REJECT",
            proposalPath: upperGreekPath,
            createdAt: iso(12, 14),
            completedAt: iso(13, 14),
          });
          yield* review(shaOf(r3), {
            reply: "VERDICT: ACCEPT",
            proposalPath: r3Path,
            createdAt: iso(14, 14),
            completedAt: iso(15, 14),
          });
          assert.strictEqual(yield* refusalAt(r3Path), "TWO_ROUND_CAP_REACHED");
        }),
      ),
  );

  it.effect(
    "3e: U+2028 and U+2029 in PROPOSAL_PATH connect post-cutoff lineage and keep Round 3 locked",
    () =>
      run((world) =>
        Effect.gen(function* () {
          for (const sep of ["\u2028", "\u2029"]) {
            const r1 = `${VALID}\nSep R1 ${sep.codePointAt(0)}.\n`;
            const r2 = `${VALID}\nSep R2 ${sep.codePointAt(0)}.\n`;
            const r3 = `${VALID}\nSep R3 ${sep.codePointAt(0)}.\n`;
            const draftName = `plan${sep}v1.md`;
            const r3Path = writeDraft(world, draftName, r3);
            yield* review(shaOf(r1), {
              reply: "VERDICT: REJECT",
              proposalPath: r3Path,
              createdAt: iso(10, 14),
              completedAt: iso(11, 14),
            });
            yield* review(shaOf(r2), {
              model: "gpt-6.2-astra",
              instance: "codex",
              reply: "VERDICT: REJECT",
              proposalPath: r3Path,
              createdAt: iso(12, 14),
              completedAt: iso(13, 14),
            });
            yield* review(shaOf(r3), {
              reply: "VERDICT: ACCEPT",
              proposalPath: r3Path,
              createdAt: iso(14, 14),
              completedAt: iso(15, 14),
            });
            assert.strictEqual(yield* refusalAt(r3Path), "TWO_ROUND_CAP_REACHED");
          }
        }),
      ),
  );

  it.effect(
    "3e: Turkish dotted-I PRIOR_PROPOSAL_SHA256 connects post-cutoff lineage and keeps Round 3 locked",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const r1 = `${VALID}\nTurkish prior R1.\n`;
          const r2 = `${VALID}\nTurkish prior R2.\n`;
          const r3 = `${VALID}\nTurkish prior R3.\n`;
          yield* review(shaOf(r1), {
            reply: "VERDICT: REJECT",
            createdAt: iso(10, 14),
            completedAt: iso(11, 14),
          });
          yield* review(shaOf(r2), {
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: REJECT",
            priorHash: shaOf(r1),
            priorHeaderLabel: "PR\u0130OR_PROPOSAL_SHA256",
            createdAt: iso(12, 14),
            completedAt: iso(13, 14),
          });
          yield* review(shaOf(r3), {
            reply: "VERDICT: ACCEPT",
            priorHash: shaOf(r2),
            priorHeaderLabel: "PR\u0130OR_PROPOSAL_SHA256",
            createdAt: iso(14, 14),
            completedAt: iso(15, 14),
          });
          assert.strictEqual(
            yield* proposeRefusal(world, "turkish-prior-r3.md", r3),
            "TWO_ROUND_CAP_REACHED",
          );
        }),
      ),
  );

  it.effect(
    "3e: duplicate Turkish Split positions heading selects the first uncited section and stays locked",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const r1 = `${VALID}\nDup split R1.\n`;
          const r2 =
            `${VALID}\n` +
            "## SPL\u0130T POS\u0130T\u0130ONS\nNo prior hash cited in the first Turkish heading.\n\n" +
            `## Split positions\nSecond heading cites R1 (${shaOf(r1)}) and round 2 disagrees.\n`;
          yield* review(shaOf(r1), {
            reply: "VERDICT: REJECT",
            createdAt: iso(10, 14),
            completedAt: iso(11, 14),
          });
          yield* review(shaOf(r2), {
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: REJECT",
            priorHash: shaOf(r1),
            createdAt: iso(14, 14),
            completedAt: iso(15, 14),
          });
          assert.strictEqual(
            yield* proposeRefusal(world, "dup-turkish-split.md", r2),
            "TWO_ROUND_CAP_REACHED",
          );
        }),
      ),
  );

  it.effect(
    "3e: combining mark U+0345 adjacent to cited prior hash in Split positions unlocks SPLIT",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const r1 = `${VALID}\nU+0345 split R1.\n`;
          const r2 = `${VALID}\n## Split positions\nRound 1 (\u0345${shaOf(r1)}) was rejected; round 2 disagrees.\n`;
          yield* review(shaOf(r1), {
            reply: "VERDICT: REJECT",
            createdAt: iso(10, 14),
            completedAt: iso(11, 14),
          });
          yield* review(shaOf(r2), {
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: REJECT",
            priorHash: shaOf(r1),
            createdAt: iso(14, 14),
            completedAt: iso(15, 14),
          });
          const shown = yield* propose(world, "u0345-split.md", r2);
          assert.strictEqual(shown.gate, "SPLIT");
          assert.isFalse(shown.approvalLocked);
          assert.deepStrictEqual(yield* refresh(shown.turnItemId), { gateCode: "SPLIT" });
          assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
        }),
      ),
  );

  it.effect.each([
    ["single-dotdot (share\\..\\b)", "\\\\?\\UNC\\server\\share\\..\\b"],
    ["double-dotdot (share\\..\\..\\b)", "\\\\?\\UNC\\server\\share\\..\\..\\b"],
    ["nested passing control (share\\a\\..\\b)", "\\\\?\\UNC\\server\\share\\a\\..\\b"],
  ] as const)("3e: extended UNC parent traversal %s keeps Round 3 locked", ([label, r3UncPath]) =>
    run((world) =>
      Effect.gen(function* () {
        const baseUncPath = "\\\\?\\UNC\\server\\share\\b";
        const r1 = `${VALID}\nExtUNC ${label} R1.\n`;
        const r2 = `${VALID}\nExtUNC ${label} R2.\n`;
        const r3 = `${VALID}\nExtUNC ${label} R3.\n`;
        yield* review(shaOf(r1), {
          reply: "VERDICT: REJECT",
          proposalPath: baseUncPath,
          createdAt: iso(10, 14),
          completedAt: iso(11, 14),
        });
        yield* review(shaOf(r2), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: REJECT",
          proposalPath: baseUncPath,
          createdAt: iso(12, 14),
          completedAt: iso(13, 14),
        });
        yield* review(shaOf(r3), {
          reply: "VERDICT: ACCEPT",
          proposalPath: r3UncPath,
          createdAt: iso(14, 14),
          completedAt: iso(15, 14),
        });
        assert.strictEqual(
          yield* proposeRefusal(world, "ext-unc-r3.md", r3),
          "TWO_ROUND_CAP_REACHED",
          label,
        );
      }),
    ),
  );

  it.effect("3b: a reject landing after a green card is caught when Approve is clicked", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* review(shaOf(VALID), { reply: "VERDICT: ACCEPT" });
        const shown = yield* propose(world, "draft.md");
        assert.strictEqual(shown.gate, "READY");
        assert.strictEqual(
          yield* answer(shown.turnItemId, "approve", true),
          "review_not_accepted:ALLOW_UNREVIEWED_DISABLED",
        );
        yield* review(shaOf(VALID), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: REJECT",
        });
        assert.strictEqual(
          yield* answer(shown.turnItemId, "approve"),
          "review_not_accepted:REVIEW_REJECTED",
        );
        assert.strictEqual(
          yield* answer(shown.turnItemId, "approve", true),
          "review_not_accepted:REVIEW_REJECTED",
        );
        assert.deepStrictEqual(yield* Ref.get(world.sent), []);
        const card = yield* cardOf(world, shown.turnItemId);
        assert.strictEqual(card.decision, "pending");
        assert.strictEqual(card.gate.code, "REVIEW_REJECTED");
      }),
    ),
  );

  it.effect("the card carries where the latest accepted review says the change works", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* review(shaOf(VALID), {
          reply: "\n\nWHERE_IT_WORKS: BUILT IN | Ships in the app.\nFine.\nVERDICT: ACCEPT",
          completedAt: iso(11),
        });
        const { turnItemId } = yield* propose(world, "draft.md");
        const shown = yield* cardOf(world, turnItemId);
        const builtIn = {
          status: "reported",
          scope: "built_in",
          summary: "Ships in the app.",
          reviewerModel: "gemini-4-neon",
        } as const;
        assert.deepStrictEqual(shown.gate.whereItWorks, builtIn);
        // A card saved before the field existed gains it on refresh; an unchanged one is not rewritten.
        const { whereItWorks: _, ...olderGate } = shown.gate;
        yield* Ref.update(world.cards, (cards) =>
          new Map(cards).set(turnItemId, { ...shown, gate: olderGate }),
        );
        yield* refresh(turnItemId);
        yield* refresh(turnItemId);
        assert.deepStrictEqual((yield* cardOf(world, turnItemId)).gate.whereItWorks, builtIn);
        assert.strictEqual(yield* Ref.get(world.dispatched), 2);
        yield* review(shaOf(VALID), {
          model: "gpt-6.3-astra",
          instance: "codex",
          reply: `WHERE_IT_WORKS: ONLY WHERE SET UP | ${"x".repeat(600)}\nVERDICT: ACCEPT`,
          completedAt: iso(12),
        });
        assert.strictEqual(yield* answer(turnItemId, "approve"), "ok");
        const approved = yield* cardOf(world, turnItemId);
        assert.strictEqual(approved.decision, "approved");
        assert.deepStrictEqual(approved.gate.whereItWorks, {
          status: "reported",
          scope: "only_where_set_up",
          summary: "x".repeat(500),
          reviewerModel: "gpt-6.3-astra",
        });
      }),
    ),
  );

  it.effect("3b: a Review running card updates to its resolved status on refresh", () =>
    run((world) =>
      Effect.gen(function* () {
        const reviewer = yield* review(shaOf(VALID), { status: "running" });
        const shown = { turnItemId: `${ProposalCards.CARD_PREFIX}running-1` };
        const gate = {
          code: "REVIEW_RUNNING",
          ok: false,
          line: "",
          families: [],
          reviewThreadIds: [reviewer],
          checkedAt: iso(10),
        };
        yield* Ref.update(world.cards, (cards) =>
          new Map(cards).set(shown.turnItemId, {
            cardId: "running-1",
            title: "P",
            draftPath: NodePath.join(world.root, "reports", "draft.md"),
            sha256: shaOf(VALID),
            body: VALID,
            gate,
            decision: "pending",
          }),
        );
        assert.strictEqual((yield* cardOf(world, shown.turnItemId)).gate.code, "REVIEW_RUNNING");
        assert.deepStrictEqual(yield* refresh(shown.turnItemId), { gateCode: "REVIEW_RUNNING" });
        const proposedOnly = yield* Ref.get(world.dispatched);
        assert.strictEqual(proposedOnly, 0);
        yield* finishReview(reviewer, "Fine.\nVERDICT: ACCEPT");
        assert.deepStrictEqual(yield* refresh(shown.turnItemId), { gateCode: "READY" });
        const card = yield* cardOf(world, shown.turnItemId);
        assert.strictEqual(card.gate.code, "READY");
        assert.isTrue(card.gate.ok);
        assert.deepStrictEqual(card.gate.reviewThreadIds, [reviewer]);
        assert.strictEqual(card.decision, "pending");
        assert.strictEqual(yield* Ref.get(world.dispatched), 1);
        assert.deepStrictEqual(yield* Ref.get(world.sent), []);
        assert.deepStrictEqual(yield* refresh(shown.turnItemId), { gateCode: "READY" });
        assert.strictEqual(yield* Ref.get(world.dispatched), 1);
        assert.strictEqual(yield* answer(shown.turnItemId, "request_changes"), "ok");
        const decided = yield* cardOf(world, shown.turnItemId);
        const decidedCount = yield* Ref.get(world.dispatched);
        yield* review(shaOf(VALID), {
          model: "gpt-6.2-astra",
          instance: "codex",
          reply: "VERDICT: REJECT",
        });
        assert.deepStrictEqual(yield* refresh(shown.turnItemId), { gateCode: "READY" });
        assert.strictEqual(yield* Ref.get(world.dispatched), decidedCount);
        assert.deepStrictEqual(yield* cardOf(world, shown.turnItemId), decided);
        assert.strictEqual(decided.decision, "changes_requested");
      }),
    ),
  );

  it.effect(
    "a thread's answer, refresh and reply take turns; another thread's answer goes on",
    () =>
      Effect.gen(function* () {
        const other = ThreadId.make("other");
        const cardOn = (threadId: ThreadId) => `${ProposalCards.CARD_PREFIX}${threadId}`;
        const events: Array<string> = [];
        const closed = new Set<ThreadId>();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const threads = Layer.succeed(Threads.ThreadManagementService, {
          getThreadRecords: (threadId: ThreadId) =>
            Effect.gen(function* () {
              events.push(`load ${threadId}`);
              if (threadId === THREAD) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              const card = {
                gate: { code: "READY" },
                decision: closed.has(threadId) ? "closed" : "pending",
              } as OrchestrationV2ProposalCard;
              return { runs: [], turnItems: [{ ...cardItem(cardOn(threadId), card), threadId }] };
            }),
          hasAcceptedReceipt: (id: CommandId) => Effect.succeed(id === "reply"),
          dispatch: (command: { readonly type: string; readonly threadId: ThreadId }) =>
            Effect.sync(() => {
              events.push(`${command.type} ${command.threadId}`);
              if (command.type === "proposal_card.record") closed.add(command.threadId);
              return {};
            }),
        } as unknown as Threads.ThreadManagementService["Service"]);
        yield* Effect.gen(function* () {
          const service = yield* ProposalCards.ProposalCardService;
          const close = (threadId: ThreadId, press: string) =>
            answer(cardOn(threadId), "close", undefined, press, threadId);
          const reply = service.reply({
            type: "message.dispatch",
            commandId: CommandId.make("reply"),
            threadId: THREAD,
            messageId: MessageId.make("reply"),
            text: "What about the other branch?",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });
          const holding = yield* close(THREAD, "first").pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const queued = yield* Effect.forEach(
            [close(THREAD, "second"), refresh(cardOn(THREAD)), Effect.as(reply, "sent")],
            (call) => Effect.forkChild(call, { startImmediately: true }),
          );
          assert.strictEqual(yield* close(other, "elsewhere"), "ok");
          const whileHeld = ["load parent", "load other", "proposal_card.record other"];
          assert.deepStrictEqual(events, whileHeld);
          yield* Deferred.succeed(release, undefined);
          assert.strictEqual(yield* Fiber.join(holding), "ok");
          assert.deepStrictEqual(yield* Effect.forEach(queued, (call) => Fiber.join(call)), [
            "already_answered",
            { gateCode: "READY" },
            "sent",
          ]);
          assert.deepStrictEqual(events, [
            ...whileHeld,
            "proposal_card.record parent",
            "load parent",
            "load parent",
            "message.dispatch parent",
          ]);
        }).pipe(Effect.provide(servicesFor(yield* makeWorld, undefined, threads)));
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("3b: refresh of an unknown card is not_found", () =>
    run(() =>
      Effect.gen(function* () {
        const result = yield* refresh(`${ProposalCards.CARD_PREFIX}missing`).pipe(
          Effect.as("ok"),
          Effect.catchTags({ ProposalCardAnswerError: (error) => Effect.succeed(error.reason) }),
        );
        assert.strictEqual(result, "not_found");
      }),
    ),
  );

  it.effect(
    "3c: edits on disk after the call do not change the card; an edit above Review History unreviews it",
    () =>
      run((world) =>
        Effect.gen(function* () {
          yield* review(shaOf(VALID), { reply: "VERDICT: ACCEPT" });
          const shown = yield* propose(world, "draft.md");
          writeDraft(world, "draft.md", VALID.replace("Ship it.", "Ship something else."));
          const card = yield* cardOf(world, shown.turnItemId);
          assert.strictEqual(card.body, VALID);
          assert.strictEqual(card.sha256, shaOf(VALID));
          assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
          assert.strictEqual(
            yield* proposeRefusal(world, "edited.md", VALID.replace("Ship it.", "Ship it!")),
            "NO_REVIEW",
          );
          const withHistory = yield* propose(
            world,
            "history.md",
            `${VALID}\n## Review History\n- r1 accepted\n`,
          );
          assert.strictEqual(withHistory.gate, "READY");
        }),
      ),
  );

  it.effect("3d/3g: structural and path refusals store nothing", () =>
    run((world) =>
      Effect.gen(function* () {
        const service = yield* ProposalCards.ProposalCardService;
        const refusal = (draftPath: string) =>
          service.propose({ draftPath }, THREAD).pipe(
            Effect.as("shown"),
            Effect.catchTags({
              ProposalDraftError: (error) => Effect.succeed(error.code),
              ProposalProposeError: (error) => Effect.succeed(error.code),
            }),
          );
        const cases: Array<[string, string]> = [
          [
            writeDraft(world, "nosummary.md", "# P\n\nNo summary here at all.\n"),
            "MISSING_SUMMARY",
          ],
          [
            writeDraft(
              world,
              "old.md",
              "# P\n\n## In my own words\nGoal: keep threads going alone.\n",
            ),
            "MISSING_SUMMARY",
          ],
          [
            writeDraft(world, "after.md", `${VALID}\n## Review History\n- r1\n## Later\n`),
            "HEADING_AFTER_REVIEW_HISTORY",
          ],
          [writeDraft(world, "summary-only.md", SUMMARY_ONLY), "MISSING_FACTUAL_SCHEMA"],
          [
            writeDraft(
              world,
              "punct-only.md",
              VALID.replace(
                "Revert this commit; zero paid APIs or external spend.",
                "- **`>` | --- ### ok",
              ),
            ),
            "MISSING_FACTUAL_SCHEMA",
          ],
          ["reports/draft.md", "RELATIVE_PATH"],
          [NodePath.join(world.root, "reports"), "NOT_A_FILE"],
          [NodePath.join(world.root, "reports", "missing.md"), "NOT_FOUND"],
          [NodePath.join(NodeOS.tmpdir(), "outside-pgate.md"), "OUTSIDE_WORKSPACE"],
          ["\\\\server\\share\\draft.md", "NETWORK_OR_DEVICE_PATH"],
        ];
        NodeFS.writeFileSync(NodePath.join(NodeOS.tmpdir(), "outside-pgate.md"), VALID);
        const big = writeDraft(world, "big.md", VALID + "x".repeat(256 * 1024));
        cases.push([big, "TOO_LARGE"]);
        const binary = NodePath.join(world.root, "reports", "binary.md");
        NodeFS.writeFileSync(
          binary,
          Buffer.concat([Buffer.from(VALID), Buffer.from([0xff, 0xfe])]),
        );
        cases.push([binary, "INVALID_UTF8"]);
        for (const [draftPath, expected] of cases) {
          assert.strictEqual(yield* refusal(draftPath), expected, draftPath);
        }
        assert.strictEqual(yield* Ref.get(world.dispatched), 0);
      }),
    ),
  );

  it.effect(
    "3d: post-cutoff summary-only draft is refused even when reviewed, at any path; pre-cutoff stays exempt",
    () =>
      run((world) =>
        Effect.gen(function* () {
          const service = yield* ProposalCards.ProposalCardService;
          const postOnly = `${SUMMARY_ONLY}\nPost-cutoff bypass attempt.\n`;
          const postPath = writeDraft(world, "post-summary-only.md", postOnly);
          yield* review(shaOf(postOnly), {
            reply: "VERDICT: ACCEPT",
            proposalPath: postPath,
            createdAt: "2026-12-18T10:00:00Z",
            completedAt: "2026-12-18T10:01:00Z",
          });
          const postOutcome = yield* service.propose({ draftPath: postPath }, THREAD).pipe(
            Effect.as("shown"),
            Effect.catchTags({
              ProposalDraftError: (error) => Effect.succeed(error.code),
              ProposalProposeError: (error) => Effect.succeed(error.code),
            }),
          );
          assert.strictEqual(postOutcome, "MISSING_FACTUAL_SCHEMA");
          assert.strictEqual(yield* Ref.get(world.dispatched), 0);

          const preOnly = `${SUMMARY_ONLY}\nPre-cutoff lineage draft.\n`;
          const prePath = writeDraft(world, "pre-summary-only.md", preOnly);
          yield* review(shaOf(preOnly), {
            reply: "VERDICT: ACCEPT",
            proposalPath: prePath,
            createdAt: "2026-12-16T10:00:00Z",
            completedAt: "2026-12-16T10:01:00Z",
          });
          const preShown = yield* service.propose({ draftPath: prePath }, THREAD);
          assert.strictEqual(preShown.gate, "READY");
          assert.isFalse(preShown.approvalLocked);

          const pinPath = NodePath.join(
            world.root,
            "t3-setup",
            "reports",
            "bot-teams-redesign-20261211",
            "PROPOSAL-JBK-BOTS-HMAS-V1-20261213.md",
          );
          NodeFS.mkdirSync(NodePath.dirname(pinPath), { recursive: true });
          const pinOnly = `${SUMMARY_ONLY}\nFormerly pinned draft.\n`;
          NodeFS.writeFileSync(pinPath, pinOnly);
          yield* review(shaOf(pinOnly), {
            reply: "VERDICT: ACCEPT",
            proposalPath: pinPath,
            createdAt: "2026-12-18T10:05:00Z",
            completedAt: "2026-12-18T10:06:00Z",
          });
          assert.strictEqual(yield* refusalAt(pinPath), "MISSING_FACTUAL_SCHEMA");
        }),
      ),
  );

  it.effect("Request changes closes the card and tells the agent", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* review(shaOf(VALID), { reply: "VERDICT: ACCEPT" });
        const shown = yield* propose(world, "draft.md");
        // A fork lists the card with its own thread's id on it.
        const fork = ThreadId.make("fork");
        const fromFork = yield* answer(shown.turnItemId, "close", undefined, "fork", fork);
        assert.strictEqual(fromFork, "not_found");
        assert.strictEqual((yield* cardOf(world, shown.turnItemId)).decision, "pending");
        assert.strictEqual(yield* answer(shown.turnItemId, "request_changes"), "ok");
        assert.strictEqual((yield* cardOf(world, shown.turnItemId)).decision, "changes_requested");
        const [message] = yield* Ref.get(world.sent);
        assert.include(message, "Requested changes");
      }),
    ),
  );

  it.effect(
    "proposalReviewPolicy: fresh-context lets same-family delegated children satisfy READY/SPLIT/2-round cap while default cross-family blocks SAME_FAMILY",
    () =>
      Effect.gen(function* () {
        // Default cross-family policy blocks same-family delegated review
        yield* run((world) =>
          Effect.gen(function* () {
            const draftPath = writeDraft(world, "same-family-default.md", VALID);
            yield* review(shaOf(VALID), {
              instance: "claudeAgent_2",
              model: "claude-opus-5-5",
              reply: "VERDICT: ACCEPT",
              proposalPath: draftPath,
              createdAt: "2026-12-18T11:00:00Z",
              completedAt: "2026-12-18T11:01:00Z",
            });
            assert.strictEqual(yield* refusalAt(draftPath), "SAME_FAMILY");
          }),
        );

        // Opt-in fresh-context policy accepts same-family delegated review with honest reviewMode
        yield* run(
          (world) =>
            Effect.gen(function* () {
              const draftPath = writeDraft(world, "same-family-fresh.md", VALID);
              yield* review(shaOf(VALID), {
                instance: "claudeAgent_2",
                model: "claude-opus-5-5",
                reply: "VERDICT: ACCEPT",
                proposalPath: draftPath,
                createdAt: "2026-12-18T11:02:00Z",
                completedAt: "2026-12-18T11:03:00Z",
              });
              const shown = yield* propose(world, "same-family-fresh.md", VALID);
              assert.strictEqual(shown.gate, "READY");
              const card = yield* cardOf(world, shown.turnItemId);
              assert.strictEqual(card.gate.reviewMode, "fresh-context");
              assert.deepStrictEqual(card.gate.families, ["claude"]);
              assert.strictEqual(yield* answer(shown.turnItemId, "approve"), "ok");
              const [msg] = yield* Ref.get(world.sent);
              assert.include(msg, "fresh-context, same family");

              // Self-review on the parent thread itself (threadId === parentThreadId) stays refused
              const selfGate = yield* checkDraftText(
                VALID,
                () =>
                  Effect.succeed([
                    {
                      threadId: THREAD,
                      projectId: "project",
                      title: "Self review",
                      createdAt: "2026-12-18T11:04:00Z",
                      parentThreadId: THREAD,
                      runId: "self-run",
                      provider: "claudeAgent",
                      providerInstanceId: "claudeAgent_2",
                      model: "claude-opus-5-5",
                      requestedAt: "2026-12-18T11:04:00Z",
                      completedAt: "2026-12-18T11:05:00Z",
                      parentRun: {
                        runId: RUN,
                        provider: "claudeAgent",
                        providerInstanceId: "claudeAgent_2",
                        model: "claude-opus-5-5",
                        requestedAt: "2026-12-18T11:00:00Z",
                        completedAt: null,
                      },
                      status: "completed",
                      userText: `PROPOSAL_SHA256: ${shaOf(VALID)}\nReview it.`,
                      assistantText: "VERDICT: ACCEPT",
                    },
                  ]),
                { draftPath, allowSameFamily: true },
              );
              assert.isFalse(selfGate.ok);
              assert.strictEqual(selfGate.code, "SAME_FAMILY");
            }),
          { proposalReviewPolicy: "fresh-context" },
        );

        // Fresh-context still enforces 2-round cap and SPLIT on same-family rejections
        yield* run(
          (world) =>
            Effect.gen(function* () {
              const r1Text = `${VALID}\nRound 1 attempt.\n`;
              const r1Sha = shaOf(r1Text);
              const r1Path = writeDraft(world, "fresh-cap.md", r1Text);
              yield* review(r1Sha, {
                instance: "claudeAgent_2",
                model: "claude-opus-5-5",
                reply: "VERDICT: REJECT",
                proposalPath: r1Path,
                createdAt: "2026-12-18T11:10:00Z",
                completedAt: "2026-12-18T11:11:00Z",
              });
              const r2Text = `${VALID}\n## Split positions\nPrior ${r1Sha}: both sides summarized clearly for owner choice.\n`;
              const r2Sha = shaOf(r2Text);
              const r2Path = writeDraft(world, "fresh-cap.md", r2Text);
              yield* review(r2Sha, {
                instance: "claudeAgent_2",
                model: "claude-opus-5-5",
                priorHash: r1Sha,
                reply: "VERDICT: REJECT",
                proposalPath: r2Path,
                createdAt: "2026-12-18T11:12:00Z",
                completedAt: "2026-12-18T11:13:00Z",
              });
              const splitShown = yield* propose(world, "fresh-cap.md", r2Text);
              assert.strictEqual(splitShown.gate, "SPLIT");
              assert.strictEqual(
                (yield* cardOf(world, splitShown.turnItemId)).gate.reviewMode,
                "fresh-context",
              );

              // Third rejection in same lineage hits TWO_ROUND_CAP_REACHED even in fresh-context
              const r3Text = `${VALID}\nRound 3 attempt.\n`;
              const r3Sha = shaOf(r3Text);
              const r3Path = writeDraft(world, "fresh-cap.md", r3Text);
              yield* review(r3Sha, {
                instance: "claudeAgent_2",
                model: "claude-opus-5-5",
                priorHash: r2Sha,
                reply: "VERDICT: REJECT",
                proposalPath: r3Path,
                createdAt: "2026-12-18T11:14:00Z",
                completedAt: "2026-12-18T11:15:00Z",
              });
              assert.strictEqual(yield* refusalAt(r3Path), "TWO_ROUND_CAP_REACHED");
            }),
          { proposalReviewPolicy: "fresh-context" },
        );
      }),
  );

  it.effect(
    "propose records a proposal_card settlement hold and answering releases only that card's hold",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const dbPath = NodePath.join(world.root, "statev2.sqlite");
        const checkIso = iso(30);
        const [m, d, o] = [ThreadId.make("t:m"), ThreadId.make("t:d"), ThreadId.make("t:o")];
        const iid = ProviderInstanceId.make("claudeAgent_2");
        const dbLayer = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
        const orchLayer = Layer.mergeAll(
          dbLayer,
          ProviderReplayHarness.layerWithRegistry(
            { name: "proposal-holds" },
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: iid,
                driver: "claudeAgent",
                getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
                planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
                openSession: () => Effect.die("unused"),
              } as never,
            ]),
            { databaseLayer: dbLayer, runEffectWorker: false },
          ),
        );
        const realThreads = Layer.effect(
          Threads.ThreadManagementService,
          Effect.gen(function* () {
            const orch = yield* Orchestrator.OrchestratorV2;
            const proj = yield* ProjectionStore.ProjectionStoreV2;
            return {
              getThreadShell: orch.getThreadShell,
              getThreadRecords: proj.getThreadRecords,
              dispatch: (cmd: Parameters<typeof orch.dispatch>[0]) =>
                orch
                  .dispatch(cmd)
                  .pipe(
                    Effect.tap(() =>
                      cmd.type === "proposal_card.record"
                        ? Ref.update(world.cards, (c) => new Map(c).set(cmd.turnItemId, cmd.card))
                        : Effect.void,
                    ),
                  ),
              hasAcceptedReceipt: () => Effect.succeed(false),
              sendToThread: sendThrough(orch),
            } as unknown as Threads.ThreadManagementService["Service"];
          }),
        );
        const holdsOf = (id: ThreadId) =>
          SettlementHolds.listActiveSettlementHolds(id, checkIso).pipe(
            Effect.map((r) => r.map((h) => `${h.holdKind}:${h.holdKey}:${h.expiresAt}`)),
          );
        const checkOthers = () =>
          Effect.forEach([m, d, o], holdsOf).pipe(
            Effect.map((a) =>
              assert.deepStrictEqual(a, [["timer:t1:null"], [], ["proposal_card:c:o:null"]]),
            ),
          );
        yield* Effect.gen(function* () {
          const orch = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const doneAt = DateTime.makeUnsafe(checkIso);
          const meta = { createdBy: "user" as const, creationSource: "web" as const };
          const modelSelection = { instanceId: iid, model: "claude-opus-5-5" };
          const cid = CommandId.make;
          const settle = (threadId: ThreadId, k: string) =>
            orch.dispatch({ type: "thread.settle", commandId: cid(k), threadId });
          const startRun = (tag: string) =>
            orch.dispatch({
              ...meta,
              type: "message.dispatch",
              commandId: CommandId.make(`m:${tag}`),
              messageId: MessageId.make(`m:${tag}`),
              threadId: THREAD,
              text: tag,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
          const finishRun = (tag: string) =>
            orch.getThreadProjection(THREAD).pipe(
              Effect.flatMap((p) => {
                const run = p.runs.findLast((candidate) => candidate.status !== "completed")!;
                const payload = { ...run, status: "completed" as const, completedAt: doneAt };
                return sink.write({
                  events: [
                    {
                      id: EventId.make(`done:${tag}`),
                      type: "run.updated",
                      threadId: THREAD,
                      runId: run.id,
                      occurredAt: doneAt,
                      payload,
                    },
                  ],
                });
              }),
            );
          for (const threadId of [THREAD, m, d, o]) {
            yield* orch.dispatch({
              ...meta,
              type: "thread.create",
              commandId: CommandId.make(`c:${threadId}`),
              threadId,
              projectId: ProjectId.make("project"),
              title: threadId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
          }
          yield* startRun("p1");
          assert.strictEqual(yield* proposeRefusal(world, "unreviewed.md"), "NO_REVIEW");
          assert.deepStrictEqual(
            yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso),
            [],
          );

          const [valid2, valid3] = [`${VALID}\nSecond.\n`, `${VALID}\nThird.\n`];
          for (const text of [VALID, valid2, valid3]) {
            yield* review(shaOf(text), { reply: "VERDICT: ACCEPT" });
          }
          const shown1 = yield* propose(world, "hold-1.md");
          const card1 = yield* cardOf(world, shown1.turnItemId);
          const holdsAfter1 = yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso);
          assert.deepStrictEqual(
            holdsAfter1.map((h) => [h.holdKind, h.holdKey, h.expiresAt]),
            [["proposal_card", card1.cardId, null]],
          );

          assert.strictEqual(
            yield* answer(shown1.turnItemId, "approve", true),
            "review_not_accepted:ALLOW_UNREVIEWED_DISABLED",
          );
          assert.lengthOf(yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso), 1);

          const shown2 = yield* propose(world, "hold-2.md", valid2);
          const card2 = yield* cardOf(world, shown2.turnItemId);
          assert.deepStrictEqual(
            (yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso))
              .map((h) => h.holdKey)
              .toSorted(),
            [card1.cardId, card2.cardId].toSorted(),
          );

          yield* finishRun("p1");
          yield* startRun("u1");
          yield* finishRun("u1");
          const snapshotAt = (yield* orch.getThreadProjection(THREAD)).thread.updatedAt;
          const auto = orch.dispatch({
            type: "thread.auto-settle",
            commandId: cid("a"),
            threadId: THREAD,
            snapshotAt,
          });
          assert.instanceOf(yield* Effect.flip(auto), Orchestrator.OrchestratorDispatchError);
          const pair = [card1, card2].map((c) => `proposal_card:${c.cardId}:null`).toSorted();
          assert.deepStrictEqual((yield* holdsOf(THREAD)).toSorted(), pair);

          assert.strictEqual(yield* answer(shown1.turnItemId, "approve"), "ok");
          assert.deepStrictEqual(
            (yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso)).map(
              (h) => h.holdKey,
            ),
            [card2.cardId],
          );

          assert.strictEqual(yield* answer(shown2.turnItemId, "request_changes"), "ok");
          assert.deepStrictEqual(
            yield* SettlementHolds.listActiveSettlementHolds(THREAD, checkIso),
            [],
          );

          yield* finishRun("answer-2");
          yield* finishRun("answer-1");
          yield* startRun("p2");
          const shown3 = yield* propose(world, "hold-3.md", valid3);
          yield* finishRun("p2");
          const [raceAnswer] = yield* Effect.all(
            // Settling is refused once the answer has started its turn.
            [answer(shown3.turnItemId, "approve"), Effect.exit(settle(THREAD, "s:race"))],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(raceAnswer, "ok");
          assert.deepStrictEqual(yield* holdsOf(THREAD), []);
          yield* sql`INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at) VALUES (${m}, 'proposal_card', 'c:m', 'p', ${checkIso}, NULL), (${m}, 'timer', 't1', 't', ${checkIso}, NULL), (${d}, 'proposal_card', 'c:d', 'p', ${checkIso}, NULL), (${o}, 'proposal_card', 'c:o', 'p', ${checkIso}, NULL)`;
          yield* settle(m, "s:m");
          yield* orch.dispatch({ type: "thread.delete", commandId: cid("d:1"), threadId: d });
          yield* checkOthers();
          yield* sql`INSERT INTO jeongu_settlement_holds (thread_id, hold_kind, hold_key, reason, created_at, expires_at) VALUES (${m}, 'proposal_card', 'o-s', 'b2', ${checkIso}, NULL), (${d}, 'proposal_card', 'o-d', 'b2', ${checkIso}, NULL)`;
        }).pipe(
          Effect.provide(Layer.provideMerge(servicesFor(world, undefined, realThreads), orchLayer)),
        );
        yield* Effect.gen(function* () {
          assert.equal(yield* SettlementHolds.sweepOrphanedProposalCardHolds(), 2);
          yield* checkOthers();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      }),
  );

  it.effect(
    "refuses Decision: None and DB-wide duplicate sha256 on propose while keeping refresh and answer working",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const iid = ProviderInstanceId.make("claudeAgent_2");
        const dbLayer = Sqlite.layerMemory;
        const orchLayer = Layer.mergeAll(
          dbLayer,
          ProviderReplayHarness.layerWithRegistry(
            { name: "proposal-dedup" },
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: iid,
                driver: "claudeAgent",
                getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
                planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
                openSession: () => Effect.die("unused"),
              } as never,
            ]),
            { databaseLayer: dbLayer, runEffectWorker: false },
          ),
        );
        const realThreads = Layer.effect(
          Threads.ThreadManagementService,
          Effect.gen(function* () {
            const orch = yield* Orchestrator.OrchestratorV2;
            const proj = yield* ProjectionStore.ProjectionStoreV2;
            return {
              getThreadShell: orch.getThreadShell,
              getThreadRecords: proj.getThreadRecords,
              dispatch: (cmd: Parameters<typeof orch.dispatch>[0]) =>
                Effect.yieldNow.pipe(Effect.andThen(orch.dispatch(cmd))),
              hasAcceptedReceipt: () => Effect.succeed(false),
              sendToThread: sendThrough(orch),
            } as unknown as Threads.ThreadManagementService["Service"];
          }),
        );
        yield* Effect.gen(function* () {
          const orch = yield* Orchestrator.OrchestratorV2;
          const service = yield* ProposalCards.ProposalCardService;
          const otherThread = ThreadId.make("parent:other");
          const meta = { createdBy: "user" as const, creationSource: "web" as const };
          const modelSelection = { instanceId: iid, model: "claude-opus-5-5" };
          for (const threadId of [THREAD, otherThread]) {
            yield* orch.dispatch({
              ...meta,
              type: "thread.create",
              commandId: CommandId.make(`c:${threadId}`),
              threadId,
              projectId: ProjectId.make("project"),
              title: threadId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* orch.dispatch({
              ...meta,
              type: "message.dispatch",
              commandId: CommandId.make(`m:${threadId}`),
              messageId: MessageId.make(`m:${threadId}`),
              threadId,
              text: "start",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
          }

          const noDec1 = VALID.replace(
            "Reply approve to install the candidate build after its checks pass.",
            "None — already covered by prior approval.",
          );
          const noDec2 = VALID.replace(
            "Reply approve to install the candidate build after its checks pass.",
            "**None**",
          );
          const realDec = VALID.replace(
            "Reply approve to install the candidate build after its checks pass.",
            "Nonetheless approve installing the candidate build.",
          );
          for (const text of [noDec1, noDec2, realDec, VALID]) {
            yield* review(shaOf(text), { reply: "VERDICT: ACCEPT" });
          }
          assert.strictEqual(
            yield* proposeRefusal(world, "nd1.md", noDec1),
            "NO_DECISION_REQUIRED",
          );
          assert.strictEqual(
            yield* proposeRefusal(world, "nd2.md", noDec2),
            "NO_DECISION_REQUIRED",
          );
          const realShown = yield* propose(world, "real.md", realDec);
          assert.strictEqual(realShown.status, "shown");
          assert.strictEqual(yield* answer(realShown.turnItemId, "request_changes"), "ok");

          const pA = writeDraft(world, "dup-a.md", VALID);
          const pB = writeDraft(world, "dup-b.md", VALID);
          const outcomes = yield* Effect.forEach(
            [pA, pB],
            (draftPath) =>
              service.propose({ draftPath }, THREAD).pipe(
                Effect.map((r) => ({ tag: "shown" as const, id: r.turnItemId })),
                Effect.catchTags({
                  ProposalProposeError: (e) => Effect.succeed({ tag: e.code, id: "" }),
                }),
              ),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(outcomes.map((o) => o.tag).toSorted(), [
            "DUPLICATE_PROPOSAL_CARD",
            "shown",
          ]);
          const shownId = outcomes.find((o) => o.tag === "shown")!.id;
          assert.strictEqual((yield* refresh(shownId)).gateCode, "READY");
          assert.strictEqual(yield* answer(shownId, "approve"), "ok");

          const secondAttempt = yield* service
            .propose({ draftPath: pA }, otherThread)
            .pipe(Effect.flip);
          assert.strictEqual(secondAttempt._tag, "ProposalProposeError");
          assert.strictEqual(secondAttempt.code, "DUPLICATE_PROPOSAL_CARD");
          const checkedDuplicate = yield* service
            .propose({ draftPath: pA, checkOnly: true }, otherThread)
            .pipe(Effect.flip);
          assert.strictEqual(checkedDuplicate.message, secondAttempt.message);

          yield* orch.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("del:parent"),
            threadId: THREAD,
          });
          const afterDelete = yield* service
            .propose({ draftPath: pA }, otherThread)
            .pipe(Effect.flip);
          assert.strictEqual(afterDelete._tag, "ProposalProposeError");
          assert.strictEqual(afterDelete.code, "DUPLICATE_PROPOSAL_CARD");
        }).pipe(
          Effect.provide(Layer.provideMerge(servicesFor(world, undefined, realThreads), orchLayer)),
        );
      }),
  );
});

describe("an answer and its message", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent_2");
  const user = (id: string) => ({
    createdBy: "user" as const,
    creationSource: "web" as const,
    commandId: CommandId.make(id),
    threadId: THREAD,
  });
  const providerInstances = (enabled: boolean) => ({
    [instanceId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled },
  });

  /** The real thread service, with a running turn that shows an accepted card. */
  const withShownCard = <A, E, R>(
    body: (shown: {
      readonly world: World;
      readonly turnItemId: string;
      readonly provider: { queues: boolean };
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const provider = { queues: true };
      const database = Sqlite.layerMemory;
      const orchestration = ProviderReplayHarness.layerWithRegistry(
        { name: "proposal-answer" },
        ProviderAdapterRegistry.layerFromAdapters([
          {
            instanceId,
            driver: "claudeAgent",
            getCapabilities: () =>
              Effect.sync(() => ({
                ...CodexProviderCapabilities,
                turns: {
                  ...CodexProviderCapabilities.turns,
                  supportsQueuedMessages: provider.queues,
                },
              })),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: () => Effect.die("unused"),
          } as never,
        ]),
        { databaseLayer: database, runEffectWorker: false },
      );
      const threads = Threads.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            orchestration,
            database,
            ServerSettings.layerTest({ providerInstances: providerInstances(true) }),
            CommandReceiptStore.layer.pipe(Layer.provide(database)),
          ),
        ),
        Layer.orDie,
      );
      yield* Effect.gen(function* () {
        const service = yield* Threads.ThreadManagementService;
        yield* service.dispatch({
          ...user("create"),
          type: "thread.create",
          projectId: ProjectId.make("project"),
          title: "Parent",
          modelSelection: { instanceId, model: "claude-opus-5-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* service.dispatch({
          ...user("start"),
          type: "message.dispatch",
          messageId: MessageId.make("start"),
          text: "start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* review(shaOf(VALID), { reply: "VERDICT: ACCEPT" });
        const { turnItemId } = yield* propose(world, "answer.md");
        yield* body({ world, turnItemId, provider });
      }).pipe(
        Effect.provide(servicesFor(world, undefined, threads).pipe(Layer.provideMerge(threads))),
      );
    });

  const press = (turnItemId: string, commandId: string) =>
    answer(turnItemId, "approve", undefined, commandId);

  /** The card's decision, its settlement hold, and the messages sent and still queued for it. */
  const state = Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const { turnItems, messages, runs } = yield* threads.getThreadRecords(THREAD, [
      "turnItems",
      "messages",
      "runs",
    ]);
    const card = turnItems.flatMap((item) =>
      item.type === "system_notice" ? (item.proposalCard ?? []) : [],
    )[0];
    return {
      decision: card?.decision,
      decided: card?.decidedAt !== undefined || card?.answeredByMessageId !== undefined,
      held: (yield* SettlementHolds.listActiveSettlementHolds(THREAD, iso(30))).length === 1,
      sent: messages.filter((message) => message.text !== "start").length,
      queued: runs.filter((run) => run.status === "queued").length,
    };
  });
  const waiting = { decision: "pending", decided: false, held: true, sent: 0, queued: 0 };
  const approvedOnce = { decision: "approved", decided: true, held: false, sent: 1, queued: 1 };

  it.effect("a refused answer leaves the card waiting, then two presses approve it once", () =>
    withShownCard(({ turnItemId, provider }) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ providerInstances: providerInstances(false) });
        assert.match(yield* press(turnItemId, "off"), /^Provider instance .* is disabled/);
        assert.deepStrictEqual(yield* state, waiting);
        yield* settings.updateSettings({ providerInstances: providerInstances(true) });

        // The orchestrator stores its own refusals, so only a new press gets past this one.
        provider.queues = false;
        const refused = yield* press(turnItemId, "refused");
        assert.match(refused, /^ClaudeAgent_2 cannot queue messages behind an active run/);
        provider.queues = true;
        assert.strictEqual(yield* press(turnItemId, "refused"), refused);
        assert.deepStrictEqual(yield* state, waiting);

        const both = [press(turnItemId, "press-0"), press(turnItemId, "press-1")];
        const results = yield* Effect.all(both, { concurrency: "unbounded" });
        assert.deepStrictEqual(results.toSorted(), ["already_answered", "ok"]);
        // The saved press, sent again after a lost connection, gets its first result.
        assert.strictEqual(yield* press(turnItemId, `press-${results.indexOf("ok")}`), "ok");
        assert.deepStrictEqual(yield* state, approvedOnce);
      }),
    ),
  );

  it.effect("Close tells the agent nothing and lets the same text be shown again", () =>
    withShownCard(({ world, turnItemId }) =>
      Effect.gen(function* () {
        const close = (id: string) => answer(turnItemId, "close", undefined, id);
        assert.strictEqual(yield* close("press"), "ok");
        assert.strictEqual(yield* close("press"), "ok");
        assert.strictEqual(yield* close("later"), "already_answered");
        const closed = { decision: "closed", decided: true, held: false, sent: 0, queued: 0 };
        assert.deepStrictEqual(yield* state, closed);

        const again = yield* propose(world, "again.md");
        assert.notStrictEqual(again.turnItemId, turnItemId);
        assert.strictEqual(yield* proposeRefusal(world, "again.md"), "DUPLICATE_PROPOSAL_CARD");
        assert.strictEqual(yield* press(again.turnItemId, "approve"), "ok");
        assert.strictEqual(yield* proposeRefusal(world, "again.md"), "DUPLICATE_PROPOSAL_CARD");
      }),
    ),
  );

  it.effect("only the user takes back a queued answer, and the card and its hold return", () =>
    withShownCard(({ turnItemId }) =>
      Effect.gen(function* () {
        const threads = yield* Threads.ThreadManagementService;
        const queuedRuns = threads
          .getThreadRecords(THREAD, ["runs"], { runStatuses: ["queued"] })
          .pipe(Effect.map(({ runs }) => runs.map((run) => run.id)));
        const send = (id: string, extra: object) =>
          threads.dispatch({
            ...user(id),
            type: "message.dispatch",
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            ...extra,
          });
        const gate = { code: "READY", ok: true, line: "", families: [], reviewThreadIds: [] };
        const decision = {
          turnItemId,
          gate: { ...gate, checkedAt: iso(1) },
          decision: "approved",
          decidedAt: iso(1),
        };
        const twice = yield* Effect.flip(
          send("Approved proposal twice", { proposalDecisions: [decision, decision] }),
        );
        assert.match(userFacingDispatchErrorMessage(twice)!, /no longer waiting/);
        assert.deepStrictEqual(yield* state, waiting);

        yield* press(turnItemId, "first");
        // Only the server marks a message as an answer, whichever way a client sends the mark.
        const marks = { proposalAnswer: true, proposalNote: "forged" };
        const context = { version: 1 as const, records: [], ...marks };
        const unmarked = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
          const { messages } = yield* threads.getThreadRecords(threadId, ["messages"]);
          const sent = messages.find((message) => message.id === messageId);
          assert.deepStrictEqual(sent?.context, { version: 1, records: [] });
        });
        const messageId = MessageId.make("later");
        const elsewhere = ThreadId.make("elsewhere");
        yield* threads.dispatch({
          ...user("elsewhere"),
          threadId: elsewhere,
          type: "thread.create",
          projectId: ProjectId.make("project"),
          title: "Elsewhere",
          modelSelection: { instanceId, model: "claude-opus-5-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          initialMessage: { messageId, text: "later", attachments: [], context },
        });
        yield* unmarked(elsewhere, messageId);
        yield* send("later", { context });
        yield* unmarked(THREAD, messageId);
        const [runId, laterRunId] = (yield* queuedRuns) as [RunId, RunId];
        yield* threads.dispatch({
          ...user("later:edit"),
          type: "queued-run.edit",
          runId: laterRunId,
          text: "later",
          context,
        });
        yield* unmarked(THREAD, messageId);
        const { runs } = yield* threads.getThreadRecords(THREAD, ["runs"]);
        const attempts = (by: string) => ({
          cancel: threads.dispatch({ ...user(`${by}:cancel`), type: "queued-run.cancel", runId }),
          edit: threads.dispatch({
            ...user(`${by}:edit`),
            type: "queued-run.edit",
            runId,
            text: "Do something else.",
          }),
          reorder: threads.dispatch({
            ...user(`${by}:reorder`),
            type: "queued-run.reorder",
            runId,
            beforeRunId: null,
          }),
          overtake: threads.dispatch({
            ...user(`${by}:overtake`),
            type: "queued-run.reorder",
            runId: laterRunId,
            beforeRunId: runId,
          }),
          promote: threads.dispatch({
            ...user(`${by}:promote`),
            type: "queued-message.promote-to-steer",
            queuedRunId: runId,
            targetRunId: runs[0]!.id,
          }),
          interrupt: threads.interruptThread({
            ...user(`${by}:interrupt`),
            projectId: ProjectId.make("project"),
            runId,
          }),
          archive: threads.dispatch({ ...user(`${by}:archive`), type: "thread.archive" }),
        });
        const refusal = (attempt: Effect.Effect<object, Error>) =>
          Effect.flip(attempt).pipe(Effect.map((error) => userFacingDispatchErrorMessage(error)!));
        for (const [name, attempt] of Object.entries<Effect.Effect<object, Error>>(
          attempts("agent"),
        )) {
          assert.match(
            yield* refusal(attempt).pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            ),
            name === "edit" ? /cannot be edited/ : /only the user can change/,
            name,
          );
        }
        // A workflow stopping its step has no person or agent behind it.
        const following = threads.interruptThread({
          ...user("workflow:interrupt"),
          projectId: ProjectId.make("project"),
          runId,
          followRestart: true,
        });
        assert.match(yield* refusal(following), /only the user can change/);
        assert.deepStrictEqual(yield* queuedRuns, [runId, laterRunId]);

        const own = attempts("user");
        assert.match(yield* refusal(own.edit), /cannot be edited/);
        yield* own.overtake;
        assert.deepStrictEqual(yield* state, { ...approvedOnce, sent: 2, queued: 2 });
        yield* own.cancel;
        assert.deepStrictEqual(yield* state, { ...waiting, sent: 2, queued: 1 });
        // The first press, sent again late, does not approve the reopened card.
        yield* press(turnItemId, "first");
        assert.deepStrictEqual(yield* state, { ...waiting, sent: 2, queued: 1 });
        yield* press(turnItemId, "second");
        assert.deepStrictEqual(yield* state, { ...approvedOnce, sent: 3, queued: 2 });
        yield* own.archive;
        assert.deepStrictEqual(yield* state, { ...waiting, sent: 3, queued: 0 });
      }),
    ),
  );

  const layerIntake = ServerConfig.layerTest(process.cwd(), { prefix: "t3-typed-reply-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  /** What a signed-in client could send, always with a forged decision and note. */
  const typed = (id: string, text: string, cardIds: ReadonlyArray<string>, extra: object = {}) =>
    ({
      ...user(id),
      type: "message.dispatch",
      messageId: id,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      context: { version: 1, records: [], proposalAnswer: true, proposalNote: "forged" },
      proposalDecisions: cardIds.map((turnItemId) => ({ turnItemId, decision: "approved" })),
      proposalReply: { cardIds, ...extra },
      ...extra,
    }) as unknown as Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  const send = (...message: Parameters<typeof typed>) => {
    const { creationSource } = typed(...message);
    const by = { createdBy: "user", creationSource } as const;
    const command = Threads.withCreationProvenance(typed(...message), by);
    return ThreadMessageIntake.dispatchCommand(command, { managesProviders: true }).pipe(
      Effect.as("sent"),
      Effect.catch((error) => Effect.succeed(userFacingDispatchErrorMessage(error)!)),
      Effect.provide(layerIntake),
    );
  };
  const show = Effect.fnUntraced(function* (world: World, name: string) {
    const text = `${VALID}\n${name}\n`;
    yield* review(shaOf(text), { reply: "VERDICT: ACCEPT" });
    return (yield* propose(world, `${name}.md`, text)).turnItemId;
  });
  /** The cards, what the model is sent for each message, and the waits on a person still open. */
  const outcome = Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const fields = ["turnItems", "messages", "runs", "nodes", "runtimeRequests"] as const;
    const records = yield* threads.getThreadRecords(THREAD, fields);
    const prompts = yield* Effect.forEach(records.messages.slice(1), (providerMessage) =>
      restartSteerPrompt({ attempt: { reason: "initial" }, providerMessage } as never),
    );
    return {
      cards: records.turnItems.flatMap((item) => {
        const card = item.type === "system_notice" && item.proposalCard;
        return card ? [`${card.decision}:${card.gate.code}`] : [];
      }),
      prompts: prompts.map(({ promptText }) => promptText),
      runId: records.runs[1]?.id as RunId,
      waits: extractHumanWaitIntervals(records, 0).filter(({ endMs }) => endMs === null).length,
    };
  });

  it.effect.each([
    ["approved", 1, "approved", "T3 recorded this message as approval of"],
    ["approve both", 2, "approved", "T3 recorded this message as approval of"],
    ["request changes: use the G15", 1, "changes_requested", "T3 recorded this message as a req"],
    ["Ultrathink:\npark it", 1, "closed", "T3 recorded this message as closing, not approving"],
    ["approve restart", 1, "pending", '"Proposal: Wire the gate" is still waiting. This message'],
  ] as const)("typing %j records it once and tells the agent", ([text, count, decision, note]) =>
    withShownCard(({ world, turnItemId }) =>
      Effect.gen(function* () {
        const cardIds = [turnItemId];
        if (count === 2) cardIds.push(yield* show(world, "b"));
        assert.strictEqual(yield* send("typed", text, [...cardIds, turnItemId]), "sent");
        const after = yield* outcome;
        assert.deepStrictEqual(after.cards, Array(count).fill(`${decision}:READY`));
        const waiting = decision === "pending";
        assert.deepStrictEqual([after.waits, (yield* state).held], [waiting ? 1 : 0, waiting]);
        assert.isTrue(after.prompts[0]!.startsWith(`[T3 Code: ${note}`), after.prompts[0]);
        // Sent again after a lost connection.
        assert.strictEqual(yield* send("typed", text, cardIds), "sent");
        assert.deepStrictEqual(yield* outcome, after);
        // Edited into a yes, an unrecorded reply still says it is not one.
        const threads = yield* Threads.ThreadManagementService;
        const edit = { ...user("edit"), type: "queued-run.edit", text: "approved" } as const;
        yield* Effect.ignore(threads.dispatch({ ...edit, runId: after.runId }));
        assert.include((yield* outcome).prompts[0], note);
        if (decision === "closed")
          assert.match(yield* send("late", "approved", cardIds), /already answered/);
      }),
    ),
  );

  it.effect("a reply that cannot be recorded sends nothing", () =>
    withShownCard(({ world, turnItemId, provider }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const notYou = /^Only a message you send yourself/;
        const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
        const byAgent = Effect.provideService(DispatchModeLimit, modes);
        assert.match(yield* byAgent(send("agent", "approved", [turnItemId])), notYou);
        const marks = "creationSource scheduledTaskId senderThreadId linkedSender guestMessageId";
        for (const key of marks.split(" "))
          assert.match(yield* send(key, "approved", [turnItemId], { [key]: "mcp" }), notYou, key);
        assert.match(yield* send("inherited", "approved", ["proposal-card:x"]), /no longer exists/);
        // A refused file is not sent again under the same id, which would hide the reason.
        const file = { type: "file", id: "f", name: "f.txt", mimeType: "text/plain", sizeBytes: 1 };
        provider.queues = false;
        const attached = send("file", "approved", [turnItemId], { attachments: [file] });
        assert.match(yield* attached, /^Claude\w* cannot queue messages behind an active run\.$/);
        const both = [turnItemId, yield* show(world, "newer")];
        assert.match(yield* send("unseen", "approved", [turnItemId]), /^Something newer/);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ${`review-${childCount}-run`}`;
        yield* TestClock.adjust("1 second");
        assert.match(yield* send("stale", "approve both", both), /^"Pro.*can't be approved now: ./);
        const { cards, prompts } = yield* outcome;
        assert.deepStrictEqual([cards, prompts], [["pending:READY", "pending:REVIEW_RUNNING"], []]);
      }),
    ),
  );

  it.effect("Approve and send carries your words, and a later typed yes is only words", () =>
    withShownCard(({ turnItemId }) =>
      Effect.gen(function* () {
        const threads = yield* Threads.ThreadManagementService;
        const approve = (id: string) =>
          send(id, "yeah do it on the laptop", [turnItemId], { approveCardId: turnItemId });
        assert.strictEqual(yield* approve("first"), "sent");
        assert.match(yield* approve("again"), /already answered/);
        assert.strictEqual(yield* send("late", "approved", [turnItemId]), "sent");
        const { cards, prompts, runId } = yield* outcome;
        assert.deepStrictEqual(cards, ["approved:READY"]);
        assert.match(prompts[0]!, /as approval of .*\]\n\nyeah do it on the laptop$/s);
        assert.deepStrictEqual(prompts.slice(1), ["approved"]);
        // Cancelled, the card waits again, but it no longer listens after the later message.
        yield* threads.dispatch({ ...user("cancel"), type: "queued-run.cancel", runId });
        assert.match(yield* send("moved", "approved", [turnItemId]), /^Something newer/);
        // The thread's lock holds the same rule, without storing the refusal.
        const race = yield* Effect.flip(threads.dispatch(typed("race", "approved", [turnItemId])));
        assert.match(userFacingDispatchErrorMessage(race)!, /^Something newer/);
        assert.isFalse(yield* threads.hasReceipt(CommandId.make("race")));
        assert.deepStrictEqual((yield* outcome).cards, ["pending:READY"]);
      }),
    ),
  );

  it.effect("closing a stale card via answer removes it from listStale and releases its hold", () =>
    withShownCard(({ turnItemId }) =>
      Effect.gen(function* () {
        const service = yield* ProposalCards.ProposalCardService;
        const threads = yield* Threads.ThreadManagementService;
        // Before any later human message, the card is live (not stale) and holds settlement.
        assert.deepStrictEqual((yield* service.listStale()).items, []);
        assert.isTrue((yield* state).held);

        // Once the turn ends and the user sends a later non-answer message, the card becomes stale
        // while still holding settlement.
        const { runs } = yield* threads.getThreadRecords(THREAD, ["runs"]);
        yield* threads.interruptThread({
          ...user("end-turn-1"),
          projectId: ProjectId.make("project"),
          runId: runs[0]!.id,
        });
        assert.strictEqual(
          yield* send("later-question", "what about the other branch?", [], {
            dispatchMode: { type: "start_immediately" },
          }),
          "sent",
        );
        const stale = yield* service.listStale();
        assert.deepStrictEqual(
          stale.items.map((item) => item.turnItemId),
          [turnItemId],
        );
        assert.isTrue((yield* state).held);

        // Closing through the existing human-only answer path clears both listStale and the hold.
        yield* service.answer({
          threadId: THREAD,
          turnItemId: TurnItemId.make(turnItemId),
          answer: "close",
          commandId: CommandId.make("close-stale-1"),
        });
        assert.deepStrictEqual((yield* service.listStale()).items, []);
        assert.isFalse((yield* state).held);
      }),
    ),
  );
});

describe("ProposalCardService.listStale", () => {
  const seedThread = (
    id: string,
    o: {
      title?: string;
      deletedAt?: string;
      archivedAt?: string;
      settledOverride?: string;
      settledAt?: string;
      rel?: string;
    } = {},
  ) =>
    insert("orchestration_v2_projection_threads", {
      thread_id: id,
      project_id: "project",
      title: o.title ?? `Thread ${id}`,
      created_at: iso(1),
      updated_at: iso(10),
      deleted_at: o.deletedAt ?? null,
      archived_at: o.archivedAt ?? null,
      payload_json: {
        createdAt: iso(1),
        ...(o.settledOverride ? { settledOverride: o.settledOverride } : {}),
        ...(o.settledAt ? { settledAt: o.settledAt } : {}),
        lineage: { parentThreadId: null, relationshipToParent: o.rel ?? null },
      },
    });

  const seedRun = (
    runId: string,
    threadId: string,
    ordinal: number,
    extra: Record<string, unknown> = {},
  ) =>
    insert("orchestration_v2_projection_runs", {
      run_id: runId,
      thread_id: threadId,
      ordinal,
      status: (extra.status as string | undefined) ?? "completed",
      requested_at: iso(ordinal),
      payload_json: { requestedAt: iso(ordinal), ...extra },
    });

  const seedCard = (
    threadId: string,
    runId: string,
    ordinal: number,
    cardId: string,
    o: { title?: string; decision?: string; startedAt?: string } = {},
  ) =>
    insert("orchestration_v2_projection_turn_items", {
      turn_item_id: `proposal-card:${cardId}`,
      thread_id: threadId,
      run_id: runId,
      node_id: `node:${runId}`,
      ordinal,
      type: "system_notice",
      status: "completed",
      updated_at: o.startedAt ?? iso(ordinal),
      payload_json: {
        id: `proposal-card:${cardId}`,
        threadId,
        type: "system_notice",
        startedAt: o.startedAt ?? iso(ordinal),
        proposalCard: {
          cardId,
          title: o.title ?? `Card ${cardId}`,
          decision: o.decision ?? "pending",
        },
      },
    });

  const seedReply = (
    threadId: string,
    runId: string,
    ordinal: number,
    messageId: string,
    o: Record<string, unknown> = {},
  ) =>
    Effect.gen(function* () {
      const { notification, ...itemFields } = o;
      yield* insert("orchestration_v2_projection_messages", {
        message_id: messageId,
        thread_id: threadId,
        run_id: runId,
        role: "user",
        streaming: 0,
        created_at: iso(ordinal),
        updated_at: iso(ordinal),
        payload_json: { id: messageId, text: "reply", ...(notification ? { notification } : {}) },
      });
      yield* insert("orchestration_v2_projection_turn_items", {
        turn_item_id: `user-item:${messageId}`,
        thread_id: threadId,
        run_id: runId,
        node_id: `node:${runId}`,
        ordinal,
        type: "user_message",
        status: "completed",
        updated_at: iso(ordinal),
        payload_json: {
          id: `user-item:${messageId}`,
          threadId,
          type: "user_message",
          messageId,
          createdBy: "user",
          creationSource: "web",
          ...itemFields,
        },
      });
    });

  it.effect("lists only open non-subagent pending cards with a later human web/mobile reply", () =>
    run(
      () =>
        Effect.gen(function* () {
          for (const [id, title, cardId, cardTitle, startedAt, source] of [
            ["t-web", "Open Web Thread", "c-web", "Web Card", iso(10, 24), "web"],
            ["t-mob", "Open Mobile Thread", "c-mob", "Mobile Card", iso(15, 24), "mobile"],
          ] as const) {
            yield* seedThread(id, { title });
            yield* seedRun(`r-${id}-1`, id, 1);
            yield* seedRun(`r-${id}-2`, id, 2);
            yield* seedCard(id, `r-${id}-1`, 10, cardId, { title: cardTitle, startedAt });
            yield* seedReply(id, `r-${id}-2`, 20, `m-${id}`, { creationSource: source });
          }
          yield* seedCard("t-web", "r-t-web-1", 8, "c-closed", { decision: "closed" });
          yield* seedCard("t-web", "r-t-web-1", 9, "c-approved", { decision: "approved" });

          // Active card with only an earlier human message stays excluded.
          yield* seedThread("t-active");
          yield* seedRun("r-act-1", "t-active", 1);
          yield* seedReply("t-active", "r-act-1", 5, "m-act");
          yield* seedCard("t-active", "r-act-1", 10, "c-act");

          // Settled, archived, deleted, subagent threads and rolled-back cards stay excluded.
          for (const [id, opts, runStatus] of [
            ["t-settled-ov", { settledOverride: "settled" }, "completed"],
            ["t-settled-at", { settledAt: iso(25) }, "completed"],
            ["t-archived", { archivedAt: iso(25) }, "completed"],
            ["t-deleted", { deletedAt: iso(25) }, "completed"],
            ["t-subagent", { rel: "subagent" }, "completed"],
            ["t-rolled-card", {}, "rolled_back"],
          ] as const) {
            yield* seedThread(id, opts);
            yield* seedRun(`r-${id}-1`, id, 1, { status: runStatus });
            yield* seedRun(`r-${id}-2`, id, 2);
            yield* seedCard(id, `r-${id}-1`, 10, `c-${id}`);
            yield* seedReply(id, `r-${id}-2`, 20, `m-${id}`);
          }

          const service = yield* ProposalCards.ProposalCardService;
          const { queries, trace } = traceSqlRouting();
          assert.deepStrictEqual((yield* trace(service.listStale())).items, [
            {
              threadId: ThreadId.make("t-mob"),
              threadTitle: "Open Mobile Thread",
              turnItemId: TurnItemId.make("proposal-card:c-mob"),
              cardTitle: "Mobile Card",
              startedAt: iso(15, 24),
            },
            {
              threadId: ThreadId.make("t-web"),
              threadTitle: "Open Web Thread",
              turnItemId: TurnItemId.make("proposal-card:c-web"),
              cardTitle: "Web Card",
              startedAt: iso(10, 24),
            },
          ]);
          assert.deepStrictEqual(
            queries.map((query) => query.connection),
            ["reader", "reader"],
          );
        }),
      undefined,
      layerReaderDatabase,
    ),
  );

  it.effect(
    "ignores non-human, guest, proposal-answer, continuation, and rolled-back replies",
    () =>
      run(() =>
        Effect.gen(function* () {
          yield* seedThread("t-nh");
          yield* seedRun("r-nh-1", "t-nh", 1);
          yield* seedRun("r-nh-2", "t-nh", 2);
          yield* seedRun("r-nh-restart", "t-nh", 3, { restartContinuationOfRunId: "r-nh-1" });
          yield* seedRun("r-nh-usage", "t-nh", 4, { usageLimitContinuationOfRunId: "r-nh-1" });
          yield* seedRun("r-nh-rolled", "t-nh", 5, { status: "rolled_back" });
          yield* seedCard("t-nh", "r-nh-1", 10, "c-live");

          const nonQualifying: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
            ["r-nh-2", "m-agent", { createdBy: "agent" }],
            ["r-nh-2", "m-mcp", { creationSource: "mcp" }],
            ["r-nh-2", "m-server", { creationSource: "server" }],
            ["r-nh-2", "m-provider", { creationSource: "provider" }],
            ["r-nh-2", "m-sched", { scheduledTaskId: "sched:1" }],
            ["r-nh-2", "m-peer", { senderThreadId: "t-other" }],
            ["r-nh-2", "m-linked", { linkedSender: { environmentId: "env:2" } }],
            ["r-nh-2", "m-notif", { notification: { kind: "delegated_task" } }],
            ["r-nh-2", "m-guest", { context: { version: 1, records: [], guest: { label: "G" } } }],
            ["r-nh-2", "m-ans", { context: { version: 1, records: [], proposalAnswer: true } }],
            ["r-nh-2", "proposal-answer:proposal-card:other:1", {}],
            ["r-nh-2", "m-compact", { idleCompaction: "beforeCacheExpires" }],
            ["r-nh-2", "m-wf", { workflowScript: true }],
            ["r-nh-restart", "m-restart", {}],
            ["r-nh-usage", "m-usage", {}],
            ["r-nh-rolled", "m-rolled", {}],
          ];
          for (const [index, [runId, msgId, extra]] of nonQualifying.entries()) {
            yield* seedReply("t-nh", runId, 20 + index, msgId, extra);
          }

          const service = yield* ProposalCards.ProposalCardService;
          assert.deepStrictEqual((yield* service.listStale()).items, []);
        }),
      ),
  );
});
