// Proposal cards: `t3_propose` refuses unready drafts or >4 KiB summaries pre-persist; the card
// holds the draft as read once, and Approve re-checks live while refusing `allowUnreviewed`.
import {
  CommandId,
  MessageId,
  type NodeId,
  type ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThreadLineage,
  type OrchestrationV2Command,
  type OrchestrationV2ProposalCard,
  type OrchestrationV2ProposalDecision,
  OrchestrationV2ProposalGateStatus,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ProposalCardAnswerInput,
  ProposalCardAnswerError,
  type ProposalCardListStaleResult,
  type ProposalCardRefreshInput,
  type ProposalCardRefreshResult,
  type StaleProposalCard,
} from "@t3tools/contracts/proposalCard";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { readProposalReply } from "@t3tools/shared/proposalReply";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { isHumanComposerTurn } from "../jeongu/JeonGuModeStore.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { withoutGuestAttribution } from "../orchestration-v2/GuestShareDecider.ts";
import * as ListeningProposalCards from "../orchestration-v2/ListeningProposalCards.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProposalGate from "../orchestration-v2/ProposalGate.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as Projects from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type ProposalDraftError, readProposalDraft } from "./ProposalDraft.ts";

const isPreviouslyRejected = Schema.is(Orchestrator.OrchestratorCommandPreviouslyRejectedError);
const isRejected = Schema.is(Orchestrator.OrchestratorCommandRejectedError);
const isAnswerError = Schema.is(ProposalCardAnswerError);
type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
export type ProposalReplyError = ProposalCardAnswerError | Threads.ThreadManagementFailure;
/** The thread's lock found other cards. Any other rejection is stored and must not be sent again. */
const cardsChanged = (error: ProposalReplyError) =>
  isRejected(error) && isAnswerError(error.cause) && error.cause.reason === "not_listening";
const RECORDED = {
  approve: ["approved", "approval of"],
  request_changes: ["changes_requested", "a request for changes to"],
  close: ["closed", "closing, not approving,"],
} as const;

export const CARD_PREFIX = "proposal-card:";

const UTF8_ENCODER = new TextEncoder();
const utf8ByteLength = (text: string) => UTF8_ENCODER.encode(text).byteLength;
const isBoundedProposalSummary = Schema.is(
  Schema.String.check(
    Schema.makeFilter((value) => utf8ByteLength(value) <= ProposalGate.PROPOSAL_SUMMARY_MAX_BYTES),
  ),
);

export class ProposalProposeError extends Schema.TaggedError<ProposalProposeError>()(
  "ProposalProposeError",
  {
    code: Schema.Literals([
      "NO_ACTIVE_TURN",
      "SUMMARY_TOO_LARGE",
      "NO_DECISION_REQUIRED",
      "DUPLICATE_PROPOSAL_CARD",
      "STORAGE",
      ...ProposalGate.BLOCKED_GATE_CODES,
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export interface ProposeInput {
  readonly draftPath: string;
  readonly title?: string | undefined;
  /** Runs the draft, review and duplicate checks, then stops. Needs no running turn. */
  readonly checkOnly?: boolean | undefined;
}

export interface ProposeResult {
  readonly status: "shown";
  readonly turnItemId: string;
  readonly sha256: string;
  readonly gate: string;
  readonly approvalLocked: boolean;
  readonly note: string;
}

export type ProposeCheckResult = Omit<ProposeResult, "status" | "turnItemId"> & {
  readonly status: "checked";
};

type ProposeEffect<Result> = Effect.Effect<Result, ProposalProposeError | ProposalDraftError>;
interface Propose {
  (
    input: ProposeInput & { readonly checkOnly?: false | undefined },
    threadId: ThreadId,
  ): ProposeEffect<ProposeResult>;
  (input: ProposeInput, threadId: ThreadId): ProposeEffect<ProposeResult | ProposeCheckResult>;
}

type CardItem = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }> & {
  readonly proposalCard: OrchestrationV2ProposalCard;
};

export class ProposalCardService extends Context.Service<
  ProposalCardService,
  {
    readonly propose: Propose;
    readonly answer: (
      input: ProposalCardAnswerInput,
    ) => Effect.Effect<void, ProposalCardAnswerError>;
    /** Sends the user's message, recording what it says about the cards its `proposalReply` names. */
    readonly reply: (
      command: MessageDispatch,
    ) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, ProposalReplyError>;
    /** Re-checks a pending card's review and records it if it changed. Never answers the card. */
    readonly refresh: (
      input: ProposalCardRefreshInput,
    ) => Effect.Effect<ProposalCardRefreshResult, ProposalCardAnswerError>;
    /** Read-only list of open-thread pending cards that already have a later human reply. */
    readonly listStale: () => Effect.Effect<ProposalCardListStaleResult, ProposalCardAnswerError>;
  }
>()("t3/proposal/ProposalCardService") {}

const titleFrom = (text: string, fallback: string) => {
  const heading = /^#[ \t]+(.+?)[ \t]*$/mu.exec(text);
  return (heading?.[1] ?? fallback).slice(0, 200);
};

const sameWhereItWorks = Schema.toEquivalence(
  OrchestrationV2ProposalGateStatus.fields.whereItWorks,
);

const gateStatus = (gate: ProposalGate.GateResult, now: DateTime.Utc) => ({
  code: gate.code,
  ok: gate.ok,
  line: gate.line,
  families: [...gate.families],
  reviewThreadIds: [...gate.reviewThreadIds],
  ...(gate.reviewMode === undefined ? {} : { reviewMode: gate.reviewMode }),
  ...(gate.whereItWorks === undefined ? {} : { whereItWorks: gate.whereItWorks }),
  checkedAt: DateTime.formatIso(now),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* Threads.ThreadManagementService;
  const projects = yield* Projects.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  // Serialize concurrent propose calls across duplicate lookup through card persistence.
  const proposing = yield* Semaphore.make(1);
  // One answer at a time in a thread, from the live check through recording it. Dispatching takes
  // the thread's command lock inside this one, so the two must stay separate.
  const answering = yield* KeyedLock.make<ThreadId>();
  /** Closed cards are left out: showing the same text again is how a close is undone. */
  const findExistingCardsBySha = (sha256: string) =>
    sql<{
      readonly turn_item_id: string;
      readonly decision: string | null;
      readonly decided_at: string | null;
    }>`
      SELECT turn_item_id,
        json_extract(payload_json, '$.proposalCard.decision') AS decision,
        json_extract(payload_json, '$.proposalCard.decidedAt') AS decided_at
      FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id >= 'proposal-card:'
        AND turn_item_id < 'proposal-card;'
        AND json_extract(payload_json, '$.proposalCard.sha256') = ${sha256}
        AND json_extract(payload_json, '$.proposalCard.decision') IS NOT 'closed'
      ORDER BY turn_item_id ASC
    `;
  const lookup = ProposalGate.sqlReviewLookup(sql);
  const allowSameFamily = () =>
    serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.proposalReviewPolicy === "fresh-context"),
      Effect.orElseSucceed(() => false),
    );
  const storage = (cause: unknown) =>
    new ProposalProposeError({ code: "STORAGE", detail: String(cause) });

  const record = (
    item: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly turnItemId: string;
    },
    card: OrchestrationV2ProposalCard,
    commandId = `proposal-card:${card.cardId}:${card.decision}:${card.gate.checkedAt}`,
  ) =>
    threads.dispatch({
      type: "proposal_card.record",
      commandId: CommandId.make(commandId),
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      turnItemId: TurnItemId.make(item.turnItemId),
      card,
    });

  const proposeInner = Effect.fn("ProposalCardService.propose")(function* (
    input: ProposeInput,
    threadId: ThreadId,
  ) {
    const thread =
      (yield* threads.getThreadShell(threadId).pipe(Effect.mapError(storage))) ?? undefined;
    if (thread === undefined) {
      return yield* new ProposalProposeError({ code: "NO_ACTIVE_TURN", detail: "No such thread." });
    }
    const project = Option.getOrUndefined(
      yield* projects.getById(thread.projectId).pipe(Effect.mapError(storage)),
    );
    const roots = [project?.workspaceRoot, thread.worktreePath ?? undefined].filter(
      (root): root is string => typeof root === "string" && root.length > 0,
    );
    const draft = yield* readProposalDraft(input.draftPath, roots).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const gate = yield* ProposalGate.checkDraftText(draft.text, lookup, {
      draftPath: draft.realPath,
      allowSameFamily: yield* allowSameFamily(),
    });
    const { body } = ProposalGate.splitHashedBody(draft.text);
    const summary = ProposalGate.extractSection(body, "Summary")?.trim() ?? "";
    if (gate.code === "HEADING_AFTER_REVIEW_HISTORY") {
      return yield* new ProposalProposeError({ code: gate.code, detail: gate.line });
    }
    if (ProposalGate.hasNoOwnerDecision(summary)) {
      return yield* new ProposalProposeError({
        code: "NO_DECISION_REQUIRED",
        detail:
          "Summary states `Decision: None`; no owner decision is required, so no card was shown.",
      });
    }
    if (gate.code === "MISSING_SUMMARY" || gate.code === "MISSING_FACTUAL_SCHEMA") {
      return yield* new ProposalProposeError({ code: gate.code, detail: gate.line });
    }
    const summaryBytes = utf8ByteLength(summary);
    if (!isBoundedProposalSummary(summary)) {
      return yield* new ProposalProposeError({
        code: "SUMMARY_TOO_LARGE",
        detail: `\`## Summary\` is ${summaryBytes} UTF-8 bytes, exceeding the ${ProposalGate.PROPOSAL_SUMMARY_MAX_BYTES}-byte (4 KiB) limit. Tighten \`## Summary\` and link to on-disk specs/diffs instead.`,
      });
    }
    if (!gate.ok) {
      const code = gate.code === "READY" || gate.code === "SPLIT" ? "STORAGE" : gate.code;
      return yield* new ProposalProposeError({ code, detail: gate.line });
    }
    const sha256 = gate.sha256 ?? "";
    const existingCards = yield* findExistingCardsBySha(sha256).pipe(Effect.mapError(storage));
    if (existingCards.length > 0) {
      const answered = existingCards.filter(
        (row) => row.decision !== null && row.decision !== "pending",
      );
      const chosen = answered.at(-1) ?? existingCards.at(-1)!;
      const existingId = chosen.turn_item_id.startsWith(CARD_PREFIX)
        ? chosen.turn_item_id.slice(CARD_PREFIX.length)
        : chosen.turn_item_id;
      const detail =
        answered.length > 0
          ? `Exact proposal was already answered on card ${existingId} (${chosen.decision}${chosen.decided_at ? `, ${chosen.decided_at}` : ""}).`
          : `Exact proposal is already pending on card ${existingId}. Point to that card instead of creating a duplicate.`;
      return yield* new ProposalProposeError({ code: "DUPLICATE_PROPOSAL_CARD", detail });
    }
    if (input.checkOnly === true) {
      const checked: ProposeCheckResult = {
        status: "checked",
        sha256,
        gate: gate.code,
        approvalLocked: false,
        note: "Every check passed. No card was created. Call t3_propose without checkOnly to show it.",
      };
      return checked;
    }
    const runId = thread.activeRunId;
    const run =
      runId === null
        ? undefined
        : (yield* threads
            .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
            .pipe(Effect.mapError(storage))).runs.find((candidate) => candidate.id === runId);
    if (run === undefined || run.rootNodeId === null) {
      return yield* new ProposalProposeError({
        code: "NO_ACTIVE_TURN",
        detail: "A proposal card is shown in the thread's running turn, and this thread has none.",
      });
    }
    const cardId = yield* random.uuidV7();
    const now = yield* DateTime.now;
    const card: OrchestrationV2ProposalCard = {
      cardId,
      title: input.title?.trim() || titleFrom(gate.text ?? "", "Proposal"),
      draftPath: draft.realPath,
      sha256: gate.sha256 ?? "",
      body: gate.text ?? "",
      gate: gateStatus(gate, now),
      decision: "pending",
    };
    const turnItemId = `${CARD_PREFIX}${cardId}`;
    yield* record({ threadId, runId: run.id, nodeId: run.rootNodeId, turnItemId }, card).pipe(
      Effect.mapError(storage),
    );
    const result: ProposeResult = {
      status: "shown",
      turnItemId,
      sha256: card.sha256,
      gate: gate.code,
      approvalLocked: false,
      note: "The card is shown to the user with Approve enabled. End your turn and wait for their answer.",
    };
    return result;
  });
  // The cast states what `proposeInner` does: only `checkOnly: true` returns a check.
  const propose = ((input: ProposeInput, threadId: ThreadId) =>
    proposing.withPermit(proposeInner(input, threadId))) as Propose;

  const fail = (reason: ProposalCardAnswerError["reason"], gateCode?: string) =>
    Effect.fail(
      new ProposalCardAnswerError({ reason, ...(gateCode === undefined ? {} : { gateCode }) }),
    );

  /** The card the input names, owned by that thread, with where to record it. */
  const loadCard = Effect.fn("ProposalCardService.loadCard")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: string;
  }) {
    const { turnItems } = yield* threads
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["system_notice"],
        messageRoles: [],
      })
      .pipe(
        Effect.mapError((cause) => new ProposalCardAnswerError({ reason: "load_failed", cause })),
      );
    const item = turnItems.find(
      (candidate): candidate is CardItem =>
        candidate.id === input.turnItemId &&
        candidate.type === "system_notice" &&
        candidate.proposalCard !== undefined,
    );
    // A fork lists the cards it inherited; only the thread that asked answers one.
    if (
      item === undefined ||
      item.threadId !== input.threadId ||
      item.runId === null ||
      item.nodeId === null ||
      !item.id.startsWith(CARD_PREFIX)
    ) {
      return yield* fail("not_found");
    }
    return {
      card: item.proposalCard,
      target: {
        threadId: input.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
      },
    };
  });

  const sameReview = (
    a: OrchestrationV2ProposalCard["gate"],
    b: OrchestrationV2ProposalCard["gate"],
  ) =>
    a.code === b.code &&
    a.reviewMode === b.reviewMode &&
    sameWhereItWorks(a.whereItWorks, b.whereItWorks) &&
    a.reviewThreadIds.length === b.reviewThreadIds.length &&
    a.reviewThreadIds.every((id, index) => id === b.reviewThreadIds[index]);

  // Finish line 3b: a `Review running` card shows the review's result once the child finishes.
  // Shares the answer lock so a refresh cannot overwrite a decision being recorded.
  const refresh = Effect.fn("ProposalCardService.refresh")(function* (
    input: ProposalCardRefreshInput,
  ) {
    return yield* answering.withLock(
      input.threadId,
      Effect.gen(function* () {
        const { card, target } = yield* loadCard(input);
        if (card.decision !== "pending") return { gateCode: card.gate.code };
        const now = yield* DateTime.now;
        // Like Approve, this reads the stored bytes, never the file.
        const gate = gateStatus(
          yield* ProposalGate.checkDraftText(card.body, lookup, {
            draftPath: card.draftPath,
            allowSameFamily: yield* allowSameFamily(),
          }),
          now,
        );
        if (!sameReview(card.gate, gate)) {
          yield* record(target, { ...card, gate }).pipe(
            Effect.mapError(
              (cause) => new ProposalCardAnswerError({ reason: "record_failed", cause }),
            ),
          );
        }
        return { gateCode: gate.code };
      }),
    );
  });

  const answer = Effect.fn("ProposalCardService.answer")(function* (
    input: ProposalCardAnswerInput,
  ) {
    // Each press has its own id: a refusal is stored against it, so the next press starts clean.
    // The card's id in it keeps a press from replaying the receipt of any other command.
    const press = input.commandId ?? (yield* random.uuidV7().pipe(Effect.orDie));
    const answerId = `proposal-answer:${input.turnItemId}:${press}`;
    yield* answering.withLock(
      input.threadId,
      Effect.gen(function* () {
        const { card, target } = yield* loadCard(input);
        // A press sent again after a lost connection was already saved.
        if (yield* threads.hasAcceptedReceipt(CommandId.make(answerId))) return;
        if (card.decision !== "pending") return yield* fail("already_answered");
        const recordFailed = (cause: unknown) => {
          // A refused press sent again gets the stored refusal, without the wrapper naming its id.
          const detail = isPreviouslyRejected(cause)
            ? cause.detail
            : userFacingDispatchErrorMessage(cause);
          return new ProposalCardAnswerError({
            reason: "record_failed",
            ...(detail === undefined ? {} : { detail }),
            cause,
          });
        };
        const now = yield* DateTime.now;
        if (input.answer === "close") {
          const closed = { ...card, decision: "closed", decidedAt: DateTime.formatIso(now) };
          yield* record(target, closed, answerId).pipe(Effect.mapError(recordFailed));
          return;
        }
        // The live check reads the stored bytes, never the file, so it judges what the card shows.
        const gate = yield* ProposalGate.checkDraftText(card.body, lookup, {
          draftPath: card.draftPath,
          allowSameFamily: yield* allowSameFamily(),
        });
        const refreshed = { ...card, gate: gateStatus(gate, now) };
        const shell = yield* threads
          .getThreadShell(input.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new ProposalCardAnswerError({ reason: "load_failed", cause }),
            ),
          );
        if (shell === null) return yield* fail("not_found");
        const deliver = (decision: "approved" | "changes_requested", text: string) =>
          send(shell.projectId, input.threadId, answerId, text, {
            turnItemId: input.turnItemId,
            gate: refreshed.gate,
            decision,
            decidedAt: DateTime.formatIso(now),
          }).pipe(
            // The save checks the card again; one decided since the check above was answered first.
            Effect.catch((cause) =>
              Effect.flatMap(loadCard(input), (current) =>
                current.card.decision === "pending"
                  ? Effect.fail(recordFailed(cause))
                  : fail("already_answered"),
              ),
            ),
          );
        if (input.answer === "approve") {
          const reviewed = gate.ok && gate.sha256 === card.sha256;
          if (!reviewed || input.allowUnreviewed === true) {
            if (!reviewed) yield* record(target, refreshed).pipe(Effect.mapError(recordFailed));
            const code = reviewed ? "ALLOW_UNREVIEWED_DISABLED" : gate.code;
            return yield* fail("review_not_accepted", code);
          }
          const reviews =
            gate.reviewThreadIds.length === 0 ? "none" : gate.reviewThreadIds.join(", ");
          const modeNote =
            gate.reviewMode === "fresh-context" ? " (fresh-context, same family)" : "";
          const text = `Approved proposal "${card.title}" (sha256=${card.sha256}). T3 checked the review on the server: ${gate.code}${gate.families.length > 0 ? ` by ${gate.families.join(", ")}` : ""}${modeNote}; review threads: ${reviews}.`;
          yield* deliver("approved", text);
          return;
        }
        yield* deliver(
          "changes_requested",
          `Requested changes to proposal "${card.title}" (sha256=${card.sha256}). Wait for my notes on what to change.`,
        );
      }),
    );
  });

  /** The message to send: with the decisions it records, with a still-waiting note, or as typed. */
  const readReply = Effect.fnUntraced(function* (command: MessageDispatch) {
    const { cardIds: named = [], approveCardId } = command.proposalReply ?? {};
    const cardIds = [...new Set(named)];
    const failed = (reason: "load_failed" | "record_failed") =>
      Effect.mapError((cause: unknown) => new ProposalCardAnswerError({ reason, cause }));
    const { threadId } = command;
    const listening = yield* failed("load_failed")(ListeningProposalCards.read(threads, threadId));
    const kind = approveCardId ? "approve" : readProposalReply(command.text, cardIds.length).kind;
    if (kind === "none") {
      const waiting = listening.filter((shown) => cardIds.includes(shown.turnItemId));
      const titles = waiting.map(({ card }) => `"${card.title}" is still waiting. `).join("");
      const note = `${titles}This message is not recorded as approval.`;
      return withoutGuestAttribution(command, titles ? note : undefined);
    }
    const targets = yield* Effect.forEach(cardIds, (id) => loadCard({ threadId, turnItemId: id }));
    if (targets.some(({ card }) => card.decision !== "pending")) {
      // A typed yes to cards the button already approved is only words now.
      const lost = kind === "approve" && !approveCardId && listening.length === 0;
      return lost && targets.every(({ card }) => card.decision === "approved")
        ? withoutGuestAttribution(command)
        : yield* fail("already_answered");
    }
    const exact = (ids: ReadonlyArray<string>) =>
      ids.length === listening.length && listening.every((c) => ids.includes(c.turnItemId));
    if (!exact(cardIds) || (approveCardId && !exact([approveCardId])))
      return yield* fail("not_listening");
    const [decision, as] = RECORDED[kind];
    const [recorded, refused]: [Array<string>, Array<string>] = [[], []];
    const proposalDecisions: Array<OrchestrationV2ProposalDecision> = [];
    const sameFamily = { allowSameFamily: yield* allowSameFamily() };
    for (const { card, target } of targets) {
      const { body, draftPath, sha256, title } = card;
      const live = yield* ProposalGate.checkDraftText(body, lookup, { draftPath, ...sameFamily });
      const gate = gateStatus(live, yield* DateTime.now);
      if (kind === "approve" && !(live.ok && live.sha256 === sha256)) {
        yield* record(target, { ...card, gate }).pipe(failed("record_failed"));
        refused.push(`"${title}" can't be approved now: ${gate.line}`);
      }
      recorded.push(`"${title}" (sha256=${sha256}, ${[gate.code, ...gate.families].join(", ")})`);
      const turnItemId = TurnItemId.make(target.turnItemId);
      proposalDecisions.push({ turnItemId, gate, decision, decidedAt: gate.checkedAt });
    }
    const detail = refused.join(" ");
    if (detail)
      return yield* new ProposalCardAnswerError({ reason: "review_not_accepted", detail });
    const note = `T3 recorded this message as ${as} ${recorded.join(" and ")}.`;
    return { ...withoutGuestAttribution(command, note), proposalDecisions };
  });

  const reply = Effect.fn("ProposalCardService.reply")(function* (command: MessageDispatch) {
    if (
      !isHumanComposerTurn(command) ||
      command.guestMessageId !== undefined ||
      !["web", "mobile"].includes(command.creationSource) ||
      (yield* DispatchModeLimit) !== undefined
    )
      return yield* fail("not_allowed");
    // A resend gets its first result. Cards that changed before the thread's lock are read again.
    return yield* threads.hasAcceptedReceipt(command.commandId).pipe(
      Effect.flatMap((sent) => (sent ? Effect.succeed(command) : readReply(command))),
      Effect.flatMap(threads.dispatch),
      Effect.retry({ times: 1, while: cardsChanged }),
      (sending) => answering.withLock(command.threadId, sending),
    );
  });

  /** One command, so the decision and the message that carries it are saved together or not at all. */
  const send = (
    projectId: ProjectId,
    threadId: ThreadId,
    answerId: string,
    text: string,
    decision: OrchestrationV2ProposalDecision,
  ) =>
    threads.sendToThread({
      projectId,
      commandId: CommandId.make(answerId),
      threadId,
      messageId: MessageId.make(answerId),
      text,
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: "web",
      proposalDecisions: [decision],
    });

  const listStale = Effect.fn("ProposalCardService.listStale")(function* () {
    const loadFailed = (cause: unknown) =>
      new ProposalCardAnswerError({ reason: "load_failed", cause });
    const cards = yield* sql<{
      readonly turn_item_id: string;
      readonly thread_id: string;
      readonly card_ordinal: number;
      readonly thread_title: string;
      readonly relationship_to_parent: string | null;
      readonly card_title: string;
      readonly started_at: string;
    }>`
      SELECT
        c.turn_item_id,
        c.thread_id,
        c.ordinal AS card_ordinal,
        t.title AS thread_title,
        json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
        coalesce(json_extract(c.payload_json, '$.proposalCard.title'), 'Proposal') AS card_title,
        coalesce(json_extract(c.payload_json, '$.startedAt'), c.updated_at) AS started_at
      FROM orchestration_v2_projection_turn_items c
      JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      LEFT JOIN orchestration_v2_projection_runs cr ON cr.run_id = c.run_id
      WHERE c.turn_item_id >= 'proposal-card:' AND c.turn_item_id < 'proposal-card;'
        AND c.type = 'system_notice' AND c.run_id IS NOT NULL AND c.node_id IS NOT NULL
        AND json_valid(c.payload_json)
        AND json_extract(c.payload_json, '$.proposalCard.decision') = 'pending'
        AND (json_extract(c.payload_json, '$.threadId') IS NULL OR json_extract(c.payload_json, '$.threadId') = c.thread_id)
        AND (cr.run_id IS NULL OR cr.status <> 'rolled_back')
        AND t.deleted_at IS NULL AND t.archived_at IS NULL AND json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
        AND json_extract(t.payload_json, '$.settledAt') IS NULL
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      ORDER BY started_at DESC, c.turn_item_id ASC
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(loadFailed));

    if (cards.length === 0) return { items: [] };

    const relationshipByThread = new Map<
      string,
      OrchestrationV2AppThreadLineage["relationshipToParent"]
    >(
      cards.map(({ thread_id, relationship_to_parent }) => [
        thread_id,
        relationship_to_parent === "fork" || relationship_to_parent === "subagent"
          ? relationship_to_parent
          : null,
      ]),
    );
    const replies = yield* sql<{
      readonly thread_id: string;
      readonly ordinal: number;
      readonly created_by: string | null;
      readonly creation_source: string | null;
      readonly message_id: string | null;
      readonly scheduled_task_id: string | null;
      readonly sender_thread_id: string | null;
      readonly linked_sender: unknown;
      readonly idle_compaction: unknown;
      readonly workflow_script: unknown;
      readonly context_guest: unknown;
      readonly context_proposal_answer: unknown;
      readonly message_notification: unknown;
      readonly restart_continuation_of_run_id: string | null;
      readonly usage_limit_continuation_of_run_id: string | null;
    }>`
      SELECT
        u.thread_id, u.ordinal,
        coalesce(json_extract(u.payload_json, '$.createdBy'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.createdBy') END) AS created_by,
        coalesce(json_extract(u.payload_json, '$.creationSource'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.creationSource') END) AS creation_source,
        json_extract(u.payload_json, '$.messageId') AS message_id,
        json_extract(u.payload_json, '$.scheduledTaskId') AS scheduled_task_id,
        json_extract(u.payload_json, '$.senderThreadId') AS sender_thread_id,
        json_extract(u.payload_json, '$.linkedSender') AS linked_sender,
        coalesce(json_extract(u.payload_json, '$.idleCompaction'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.idleCompaction') END) AS idle_compaction,
        coalesce(json_extract(u.payload_json, '$.workflowScript'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.workflowScript') END) AS workflow_script,
        coalesce(json_extract(u.payload_json, '$.context.guest'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.context.guest') END) AS context_guest,
        coalesce(json_extract(u.payload_json, '$.context.proposalAnswer'), CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.context.proposalAnswer') END) AS context_proposal_answer,
        CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.notification') END AS message_notification,
        CASE WHEN json_valid(ur.payload_json) THEN json_extract(ur.payload_json, '$.restartContinuationOfRunId') END AS restart_continuation_of_run_id,
        CASE WHEN json_valid(ur.payload_json) THEN json_extract(ur.payload_json, '$.usageLimitContinuationOfRunId') END AS usage_limit_continuation_of_run_id
      FROM orchestration_v2_projection_turn_items u
      LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = json_extract(u.payload_json, '$.messageId')
      LEFT JOIN orchestration_v2_projection_runs ur ON ur.run_id = u.run_id
      WHERE ${sql.in("u.thread_id", [...relationshipByThread.keys()])}
        AND u.type = 'user_message' AND json_valid(u.payload_json)
        AND (json_extract(u.payload_json, '$.threadId') IS NULL OR json_extract(u.payload_json, '$.threadId') = u.thread_id)
        AND (ur.run_id IS NULL OR ur.status <> 'rolled_back')
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(loadFailed));

    const maxHumanOrdinalByThread = new Map<string, number>();
    for (const row of replies) {
      if (
        row.created_by !== "user" ||
        (row.creation_source !== "web" && row.creation_source !== "mobile") ||
        !isHumanComposerTurn({
          createdBy: row.created_by,
          creationSource: row.creation_source,
          scheduledTaskId:
            row.scheduled_task_id === null
              ? undefined
              : ScheduledTaskId.make(row.scheduled_task_id),
          notification: row.message_notification ?? undefined,
          senderThreadId:
            row.sender_thread_id === null ? undefined : ThreadId.make(row.sender_thread_id),
          linkedSender: row.linked_sender ?? undefined,
          restartContinuationOfRunId:
            row.restart_continuation_of_run_id === null
              ? undefined
              : RunId.make(row.restart_continuation_of_run_id),
          usageLimitContinuationOfRunId:
            row.usage_limit_continuation_of_run_id === null
              ? undefined
              : RunId.make(row.usage_limit_continuation_of_run_id),
          relationshipToParent: relationshipByThread.get(row.thread_id) ?? null,
        }) ||
        row.context_guest !== null ||
        row.context_proposal_answer === 1 ||
        row.context_proposal_answer === true ||
        (typeof row.message_id === "string" && row.message_id.startsWith("proposal-answer:")) ||
        row.idle_compaction !== null ||
        row.workflow_script !== null
      ) {
        continue;
      }
      const previous = maxHumanOrdinalByThread.get(row.thread_id);
      if (previous === undefined || row.ordinal > previous) {
        maxHumanOrdinalByThread.set(row.thread_id, row.ordinal);
      }
    }

    const items: Array<StaleProposalCard> = cards
      .filter(
        (card) => (maxHumanOrdinalByThread.get(card.thread_id) ?? -Infinity) > card.card_ordinal,
      )
      .map((card) => ({
        threadId: ThreadId.make(card.thread_id),
        threadTitle: card.thread_title,
        turnItemId: TurnItemId.make(card.turn_item_id),
        cardTitle: card.card_title,
        startedAt: card.started_at,
      }));
    return { items };
  });

  return ProposalCardService.of({ propose, answer, reply, refresh, listStale });
});

export const layer = Layer.effect(ProposalCardService, make);
