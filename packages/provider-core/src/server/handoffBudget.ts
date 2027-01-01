import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  isCompactionCommandMessage,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";

import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const HANDOFF_BYTE_CAP = 64_000;
export const handoffTokenCapConfig = Config.Int("T3CODE_CONTEXT_HANDOFF_TOKEN_CAP").pipe(
  Config.withDefault(DEFAULT_HANDOFF_TOKEN_CAP),
  Config.map((value) => Math.max(1_024, Math.min(HANDOFF_BYTE_CAP, value))),
);

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  let latestAcceptedRun: OrchestrationV2ThreadProjection["runs"][number] | undefined;
  for (const turn of projection.providerTurns) {
    if (turn.providerThreadId !== providerThread.id || turn.runAttemptId === null) continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (!run || run.status === "rolled_back") continue;
    if (
      turn.promptDropped !== true &&
      (latestAcceptedRun === undefined || run.ordinal > latestAcceptedRun.ordinal)
    ) {
      latestAcceptedRun = run;
    }
    if (!turn.tokenUsage || (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)) continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  if (
    latest === undefined &&
    latestAcceptedRun !== undefined &&
    providerThread.contextUsage != null
  ) {
    return {
      usage: {
        usedTokens: providerThread.contextUsage.usedTokens,
        ...(providerThread.contextUsage.maxTokens != null &&
        providerThread.contextUsage.maxTokens > 0
          ? { maxTokens: providerThread.contextUsage.maxTokens }
          : {}),
      },
      modelSelection: latestAcceptedRun.modelSelection,
      reportedAt: DateTime.formatIso(providerThread.updatedAt),
    };
  }
  return latest;
}

/** The `/compact` run that rewrote the native context after `reportedAt`, making that usage stale. */
export function compactionSinceUsage<
  Run extends Pick<
    OrchestrationV2Run,
    "providerThreadId" | "status" | "startedAt" | "userMessageId"
  >,
>(
  projection: {
    readonly runs: ReadonlyArray<Run>;
    readonly messages: ReadonlyArray<
      Pick<
        OrchestrationV2ThreadProjection["messages"][number],
        "id" | "role" | "text" | "attachments"
      >
    >;
  },
  providerThreadId: OrchestrationV2ProviderThread["id"],
  reportedAt: string,
) {
  const compactions = new Set(
    projection.messages.filter(isCompactionCommandMessage).map((message) => message.id),
  );
  if (compactions.size === 0) return undefined;
  const reported = Date.parse(reportedAt);
  return projection.runs.findLast(
    (run) =>
      run.status === "completed" &&
      run.providerThreadId === providerThreadId &&
      compactions.has(run.userMessageId) &&
      run.startedAt !== null &&
      DateTime.toEpochMillis(run.startedAt) > reported,
  );
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap: number): number {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

/** The tokens a handoff shares with the native session. None are left once that session fills it. */
export function handoffWindow(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "contextUsage">;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  return Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const window = handoffWindow(input);
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(
    Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0),
    Math.ceil(window / 2),
  );
  return Math.max(
    0,
    Math.min(handoffByteCap(input.tokenCap), window - native - current - workReserve),
  );
}

export const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;
const HANDOFF_FAILED_COMMAND_OUTPUT_CHARS = 3_000;
const FAILURE_LINE_PATTERN =
  /(?:\b[a-z]*error\b|\berr_[a-z0-9_]+\b|\b(?:fail(?:ed|ure)?|fatal|exception|traceback|panic|blocked|rejected|denied|enoent|eacces|sigsegv|sigkill)\b|^\s*(?:[✖×✘]|at\s+.+:\d+|file\s+"[^"]+",\s+line\s+\d+|expected:|received:))/i;
const ZERO_FAILURE_SUMMARY = /^\s*(?:[-*]\s*)?0\s+(?:errors?|failures?|failed)\b/i;

const sliceSafe = (text: string, max: number, fromEnd = false): string =>
  max <= 0
    ? ""
    : fromEnd
      ? text.slice(-max).replace(/^[\uDC00-\uDFFF]/u, "")
      : text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "");

// One line can hold megabytes (minified code, JSON), and the pattern can backtrack over all of it.
const FAILURE_LINE_TEST_CHARS = 1_000;

const extractFailureLines = (middle: string, budget: number): string => {
  const kept: Array<string> = [];
  let used = 0;
  // Output can run to megabytes, so walk its lines instead of splitting it into an array.
  for (let start = 0; start < middle.length;) {
    const newline = middle.indexOf("\n", start);
    const end = newline === -1 ? middle.length : newline;
    const testEnd = Math.min(end, start + FAILURE_LINE_TEST_CHARS);
    const line = middle.slice(start, testEnd).replace(/\r$/, "");
    start = end + 1;
    if (!FAILURE_LINE_PATTERN.test(line) || ZERO_FAILURE_SUMMARY.test(line)) continue;
    const sep = kept.length === 0 ? 0 : 1;
    const clipped = sliceSafe(line, Math.min(240, budget - used - sep));
    if (!clipped) break;
    kept.push(clipped);
    used += sep + clipped.length;
  }
  return kept.join("\n");
};

const TRUNCATED_PREFIX = "[truncated]\n";

export const isFailedCommand = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
): boolean =>
  (item.exitCode !== undefined && item.exitCode !== 0) ||
  item.status === "failed" ||
  item.outputIndicatesFailure === true;

/**
 * A failed command's start, error lines and tail. Pass the whole output: errors before an earlier
 * cut are already lost. A result passed in again comes back unchanged.
 */
export function limitFailedOutput(output: string): string {
  if (output.length <= HANDOFF_FAILED_COMMAND_OUTPUT_CHARS) return output;
  const midMarker = "\n[truncated: failure lines preserved]\n";
  const tailMarker = "\n[truncated]\n";
  const bodyBudget = HANDOFF_FAILED_COMMAND_OUTPUT_CHARS - TRUNCATED_PREFIX.length;
  const contentBudget = bodyBudget - midMarker.length - tailMarker.length;
  const headRaw = sliceSafe(output, Math.min(300, Math.floor(contentBudget * 0.15)));
  const headCut = headRaw.lastIndexOf("\n");
  const head = headCut > 0 ? headRaw.slice(0, headCut) : headRaw;
  const baseTailStart = Math.max(head.length, output.length - HANDOFF_COMMAND_OUTPUT_CHARS);
  const middle = output.slice(head.length, baseTailStart);
  const failureBudget = Math.max(0, contentBudget - head.length - HANDOFF_COMMAND_OUTPUT_CHARS);
  const failures = extractFailureLines(middle, failureBudget);
  if (!failures) return `${TRUNCATED_PREFIX}${sliceSafe(output, bodyBudget, true)}`;
  // Hand all unused head/failure budget back to the tail so tail evidence never regresses below base.
  const tailBudget = contentBudget - head.length - failures.length;
  const tailRaw = sliceSafe(output, tailBudget, true);
  const tailCut = tailRaw.indexOf("\n");
  const tail =
    tailCut >= 0 && tailRaw.length - (tailCut + 1) >= HANDOFF_COMMAND_OUTPUT_CHARS
      ? tailRaw.slice(tailCut + 1)
      : tailRaw;
  return `${TRUNCATED_PREFIX}${head}${midMarker}${failures}${tailMarker}${tail}`;
}

// Keep handed-off command evidence bounded while preserving middle failure lines alongside a full tail.
export function limitCommandOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "command_execution" || item.output === undefined) return item;
  if (isFailedCommand(item)) return { ...item, output: limitFailedOutput(item.output) };
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const tail = sliceSafe(item.output, HANDOFF_COMMAND_OUTPUT_CHARS, true);
  return { ...item, output: `${TRUNCATED_PREFIX}${tail}` };
}

/** A bare /compact only asks the old provider to compact; it carries no user instruction. */
const isCompactionCommand = (message: OrchestrationV2HistoricalMessage): boolean =>
  message.compactionCommand ?? isCompactionCommandMessage(message);

export function historicalMessage(
  item: OrchestrationV2TurnItem,
  options?: { readonly hideSenderThreadId?: boolean },
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text, options);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "dynamic_tool":
      // Handoff reads strip tool arguments and results; the item ID lets the next provider read them.
      text = `Tool call: ${item.toolName ?? "unknown"} (arguments and result not included)`;
      break;
    case "web_search": {
      const refs = new Set([
        ...(item.patterns ?? []),
        ...(item.results ?? []).flatMap((result) => result.url ?? []),
      ]);
      const listed = [...refs]
        .slice(0, 5)
        .map((ref) => ref.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, ""));
      text = `Web search: ${listed.join(", ") || item.title} (results not included)`;
      break;
    }
    case "error":
      text = item.failure.message;
      break;
    case "run_interrupt_result":
      text = item.message;
      break;
    case "file_change":
      text = `File change: ${item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName}`;
      break;
    case "proposed_plan":
      text = item.markdown;
      break;
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
    ...(item.type === "user_message" &&
    (item.createdBy !== "user" || item.scheduledTaskId !== undefined)
      ? { automatedPrompt: true }
      : {}),
    // History drops attachments, so classify now; a /compact with files is an ordinary prompt.
    ...(item.type === "user_message" &&
    isCompactionCommandMessage({ role: "user", text: item.text })
      ? { compactionCommand: item.attachments.length === 0 }
      : {}),
  };
}

function renderHistoricalMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const sameRun =
    message.runId !== null &&
    previous?.runId === message.runId &&
    previous.threadId === message.threadId &&
    previous.providerThreadId === message.providerThreadId;
  // The number comes first so an item costs the same wherever selection places it.
  const source =
    message.runOrdinal !== undefined
      ? `run ${message.runOrdinal}`
      : sameRun
        ? "same thread and run"
        : `thread=${message.threadId}; run=${message.runId ?? "imported"}; provider-thread=${message.providerThreadId ?? "none"}`;
  const attached = `${message.attachedComments === undefined ? "" : `\n${message.attachedComments}`}${message.attachedExcerpts === undefined ? "" : `\n${message.attachedExcerpts}`}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}${attached}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message, index) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message, messages[index - 1]),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [
    context,
    ...messages.map((message, index) => renderHistoricalMessage(message, messages[index - 1])),
  ].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

export type HistoricalAttachedContext = Pick<
  OrchestrationV2HistoricalMessage,
  "attachedComments" | "attachedExcerpts"
>;

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "proposed_plan", "error"]);
const EXIT_CODE_LINE_PATTERN = /^Exit code:\s*(-?\d+)\s*$/m;
const hasNonZeroExitCode = (text: string): boolean => {
  const match = EXIT_CODE_LINE_PATTERN.exec(text);
  return match !== null && Number(match[1]) !== 0;
};
const isFailureItem = (message: OrchestrationV2HistoricalMessage): boolean =>
  message.kind === "error" ||
  (message.kind === "command_execution" &&
    (message.status === "failed" || hasNonZeroExitCode(message.text)));
// These carry only a name and an item ID, so they never stand in for the newest outcome.
const REFERENCE_KINDS = new Set(["dynamic_tool", "web_search"]);
// Shares of the budget, so neither can crowd out the agent's own recent work.
const USER_MESSAGE_SHARE = 0.55;
const FAILURE_SHARE = 0.125;

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly budget: number;
  /** Comments and excerpts for the message at an index, asked only of messages that were selected. */
  readonly attached?: (
    index: number,
    message: OrchestrationV2HistoricalMessage,
  ) => HistoricalAttachedContext | undefined;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count: number, wide: boolean, one: string, many: string) =>
    count === 1 && !wide ? one : many;
  const omittedList = (ids: ReadonlyArray<string>, total: number, wide = false) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, "item is", "items are")} not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `${input.coverage}\nSelected ${count} intact ${noun(count, wide, "item", "items")}; omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds, true));
  // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
  const costOf = (message: OrchestrationV2HistoricalMessage) =>
    Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
  let userMessageBytes = 0;
  const tryAdd = (index: number, share = remaining): number => {
    const message = messages[index];
    const limit = Math.min(share, remaining);
    if (message === undefined || selected.has(index) || message.text.length > limit) return 0;
    const cost = costOf(message);
    if (cost > limit) return 0;
    selected.add(index);
    remaining -= cost;
    if (isUserInstruction(message)) userMessageBytes += cost;
    // Asked for attached context once its batch is placed.
    if (input.attached !== undefined) unasked.push(index);
    return cost;
  };
  const expanded = new Map<number, OrchestrationV2HistoricalMessage>();
  const expand = (index: number, context: HistoricalAttachedContext, added: string) => {
    // Both delivery forms escape the added text the same way, so its own size is the whole cost.
    const extra = jsonByteLength(`\n${added}`) - 2;
    if (extra > remaining) return false;
    expanded.set(index, { ...(expanded.get(index) ?? messages[index]!), ...context });
    remaining -= extra;
    return true;
  };
  const unasked: Array<number> = [];
  const excerpts: Array<readonly [index: number, attachedExcerpts: string]> = [];
  // What the user attached goes in before later picks can take its room: no read recovers it,
  // unlike an omitted item. It is added to a message that already has its place, never weighed
  // with it. Within a batch every comment comes before any excerpt.
  const addAttached = () => {
    for (const index of unasked.splice(0)) {
      const { attachedComments, attachedExcerpts } =
        input.attached?.(index, messages[index]!) ?? {};
      // An excerpt is no use without the comment made on it.
      if (attachedComments !== undefined && !expand(index, { attachedComments }, attachedComments))
        continue;
      if (attachedExcerpts !== undefined) excerpts.push([index, attachedExcerpts]);
    }
    for (const [index, attachedExcerpts] of excerpts.splice(0)) {
      expand(index, { attachedExcerpts }, attachedExcerpts);
    }
  };
  const addNewestFirst = (
    matches: (message: OrchestrationV2HistoricalMessage) => boolean,
    share = remaining,
  ) => {
    let left = share;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (matches(messages[index]!)) left -= tryAdd(index, left);
    }
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item (the newest outcome) and the latest file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  // A usage-limit resume or a bare /compact is still history, but it carries no new user instruction.
  const isInstruction = (message: OrchestrationV2HistoricalMessage) =>
    message.kind === "user_message" && !message.usageLimitResume && !isCompactionCommand(message);
  const isUserInstruction = (message: OrchestrationV2HistoricalMessage) =>
    !message.automatedPrompt && isInstruction(message);
  const latestUser = messages.findLastIndex(isUserInstruction);
  const latest = messages.findLastIndex(isInstruction);
  tryAdd(latestUser);
  // An automated prompt may be the thread's brief: it yields to typed instructions, not to a reply.
  if (latest !== latestUser) {
    tryAdd(messages.findIndex(isUserInstruction));
    tryAdd(latest);
  }
  tryAdd(messages.findLastIndex((message) => message.kind === "assistant_message"));
  tryAdd(messages.findIndex(isUserInstruction));
  tryAdd(messages.findIndex(isInstruction));
  tryAdd(
    messages.findLastIndex((message) => !isTurn(message) && !REFERENCE_KINDS.has(message.kind)),
  );
  tryAdd(messages.findLastIndex((message) => message.kind === "file_change"));
  addAttached();
  addNewestFirst(
    isUserInstruction,
    Math.max(0, input.budget * USER_MESSAGE_SHARE - userMessageBytes),
  );
  addNewestFirst(isFailureItem, input.budget * FAILURE_SHARE);
  // Replies go before the remaining turns; over-allowance user messages wait for the final pass.
  addNewestFirst((message) => message.kind === "assistant_message");
  addNewestFirst((message) => isTurn(message) && !isUserInstruction(message));
  addAttached();
  addNewestFirst(() => true);
  addAttached();
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages:
      expanded.size === 0
        ? messages.filter((_, index) => selected.has(index))
        : Array.from(selected)
            .sort((a, b) => a - b)
            .map((index) => expanded.get(index) ?? messages[index]!),
    omittedItemIds,
    context: contextFor(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds]),
    omittedItems,
  };
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<{ readonly id: string }>;
}): string {
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    `Recover an omitted item only when the request needs it, with t3_thread_read({threadId:"${input.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join("\n");
}
