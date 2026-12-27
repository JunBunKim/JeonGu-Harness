import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type {
  WorkflowEnforcementStatus,
  WorkflowQuestion,
  WorkflowRun,
} from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { type M, mSource, msg } from "gt-i18n";

import type { EnvironmentThreadState } from "./state/threadState.ts";

/**
 * A bot of a project's team, as its `team/<id>/profile.json` describes it. The bot team workflows
 * read the same file, and T3 stores nothing of the team itself.
 */
export interface Bot {
  readonly id: string;
  readonly name: string;
  /** What it does, in one line. */
  readonly job: string;
  /** The bot jbk talks to; it is pinned first. */
  readonly primary: boolean;
  readonly order: number;
  /** Its picture: a file in the bot's folder. */
  readonly picture: string;
  readonly model: {
    readonly instanceId: string;
    readonly model: string;
    readonly options: ReadonlyArray<unknown>;
  };
  readonly may: ReadonlyArray<string>;
  readonly mayNot: ReadonlyArray<string>;
  readonly paused?: boolean;
}

/** A profile that cannot be shown, and why, naming the file and the field. */
export interface BotProfileProblem {
  readonly file: string;
  readonly error: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";
const isTextList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

const readJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Reads `team/<id>/profile.json`; a bad file gives the problem instead of a bot. */
export function parseBotProfile(text: string, file: string): Bot | BotProfileProblem {
  const problem = (detail: string): BotProfileProblem => ({ file, error: `${file}: ${detail}` });
  const profile = readJson(text);
  if (profile === undefined) return problem("is not JSON");
  const value = isRecord(profile) ? profile : {};
  const model = isRecord(value.model) ? value.model : {};
  const options = model.options ?? [];
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ["id", isText(value.id)],
    ["name", isText(value.name)],
    ["job", isText(value.job)],
    ["primary", typeof value.primary === "boolean"],
    ["order", typeof value.order === "number" && Number.isFinite(value.order)],
    ["picture", isText(value.picture)],
    ["model", isText(model.instanceId) && isText(model.model) && Array.isArray(options)],
    ["may", isTextList(value.may)],
    ["mayNot", isTextList(value.mayNot)],
    ["paused", value.paused === undefined || typeof value.paused === "boolean"],
  ];
  const missing = checks.find(([, valid]) => !valid);
  if (missing !== undefined) return problem(`${missing[0]} is missing or not valid`);
  const parts = file.split("/");
  const folder = parts[parts.length - 2] ?? "";
  if (value.id !== folder) return problem(`id is not the folder's name (${folder})`);
  return {
    id: String(value.id),
    name: String(value.name),
    job: String(value.job),
    primary: value.primary === true,
    order: Number(value.order),
    picture: String(value.picture),
    model: {
      instanceId: String(model.instanceId),
      model: String(model.model),
      options: Array.isArray(options) ? options : [],
    },
    may: isTextList(value.may) ? value.may : [],
    mayNot: isTextList(value.mayNot) ? value.mayNot : [],
    ...(value.paused === true ? { paused: true } : {}),
  };
}

export const isBotProfileProblem = (value: Bot | BotProfileProblem): value is BotProfileProblem =>
  "error" in value;

/** A thread the bot used before its current one. */
export interface ThreadPointerEntry {
  readonly threadId: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly reason: string | null;
}

/** `team/<id>/thread.json`: the bot's current thread and the ones before it. */
export interface ThreadPointer {
  readonly current: string | null;
  readonly history: ReadonlyArray<ThreadPointerEntry>;
}

const textOrNull = (value: unknown): string | null => (isText(value) ? value.trim() : null);

/** Reads `thread.json` for display; `readThreadPointer` tells an unreadable file from no thread. */
export function parseThreadPointer(text: string | null): ThreadPointer {
  const pointer = text === null ? undefined : readJson(text);
  if (!isRecord(pointer)) return { current: null, history: [] };
  const history = Array.isArray(pointer.history) ? pointer.history : [];
  return {
    current: textOrNull(pointer.current),
    history: history.flatMap((entry) =>
      isRecord(entry) && isText(entry.threadId)
        ? [
            {
              threadId: entry.threadId,
              from: textOrNull(entry.from),
              to: textOrNull(entry.to),
              reason: textOrNull(entry.reason),
            },
          ]
        : [],
    ),
  };
}

/** What reading one of a bot's files found. */
export type FileRead =
  | { readonly state: "missing" }
  | { readonly state: "unreadable" }
  | { readonly state: "read"; readonly contents: string };

/** `unreadable` when the bot may have a thread that `thread` does not show. */
export interface ThreadPointerRead {
  readonly thread: ThreadPointer;
  readonly threadState: "known" | "unreadable";
}

const isOptionalString = (value: unknown): boolean => value == null || typeof value === "string";
const isPointerEntry = (entry: unknown): boolean =>
  isRecord(entry) &&
  isText(entry.threadId) &&
  [entry.from, entry.to, entry.reason].every(isOptionalString);

/** Only an explicit `current: null` says the bot has no thread; leaving it out says nothing. */
const isThreadPointer = (value: unknown): boolean =>
  isRecord(value) &&
  (value.current === null || isText(value.current)) &&
  (value.history === undefined ||
    (Array.isArray(value.history) && value.history.every(isPointerEntry)));

export function readThreadPointer(file: FileRead): ThreadPointerRead {
  const text = file.state === "read" ? file.contents : null;
  const known = file.state === "missing" || (text !== null && isThreadPointer(readJson(text)));
  return { thread: parseThreadPointer(text), threadState: known ? "known" : "unreadable" };
}

export type TeamStateName = "waiting" | "working" | "idle";

/** What a bot is doing; `pendingRunId` is the run holding the card that waits on jbk. */
export interface TeamState {
  readonly state: TeamStateName;
  readonly pendingRunId?: string;
}

const isWorkingRun = (run: WorkflowRun): boolean =>
  run.endedAt === null &&
  (run.status === "running" ||
    (run.status === "waiting" &&
      typeof run.detail === "string" &&
      run.detail.startsWith("agent ")));

/**
 * A bot's state from the workflow runs' tags. Waiting: a question is open on a run tagged
 * `bot:<id>` (the oldest one's run is named). Working: a non-ended run tagged `now:<id>` is
 * running or waiting on an agent step (`detail` starting `"agent "`). Otherwise idle.
 */
export function teamState(
  bot: Pick<Bot, "id">,
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
): TeamState {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const hasTag = (run: WorkflowRun | undefined, tag: string) => run?.tags?.includes(tag) === true;
  const pending = questions
    .filter((question) => hasTag(byId.get(question.runId), `bot:${bot.id}`))
    .sort((a, b) => a.askedAt.localeCompare(b.askedAt))[0];
  if (pending !== undefined) return { state: "waiting", pendingRunId: pending.runId };
  if (runs.some((run) => isWorkingRun(run) && hasTag(run, `now:${bot.id}`))) {
    return { state: "working" };
  }
  return { state: "idle" };
}

/** The primary bot first, then by `order`. */
export function sortTeam<T extends Pick<Bot, "id" | "primary" | "order">>(
  bots: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [...bots].sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) || a.order - b.order || a.id.localeCompare(b.id),
  );
}

/** The runs of the project in this folder, and the questions they ask. */
export const scopeWorkflowsToWorkspace = (
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
  workspaceRoot: string,
) => {
  const target = normPath(workspaceRoot);
  const r = runs.filter((x) =>
    (x.tags ?? []).some((t) => t.startsWith("project:") && normPath(t.slice(8)) === target),
  );
  const ids = new Set(r.map((x) => x.runId));
  return { runs: r, questions: questions.filter((q) => ids.has(q.runId)) };
};

export const BOT_STATE_LABEL = {
  waiting: msg({ context: "what a bot is doing: it waits on a person" })`Needs you`,
  working: msg({ context: "what a bot is doing" })`Working`,
  idle: msg({ context: "what a bot is doing" })`Idle`,
} as const satisfies Record<TeamStateName, unknown>;

/** What a bot is doing, or that its runs are not known. */
export function botStateText(
  p: { readonly status: TeamState | null; readonly runsFailed: boolean },
  resolve: M = mSource,
): string {
  if (p.status !== null) return resolve(BOT_STATE_LABEL[p.status.state]);
  return p.runsFailed
    ? resolve(msg("Could not load its runs"))
    : resolve(msg("Checking its runs…"));
}

export function buildEnforcementPolicyTags(
  enf: WorkflowEnforcementStatus,
  resolve: M = mSource,
): string[] {
  return [
    ...(enf.readOnly ? ["readOnly"] : []),
    ...enf.writeRoots.map((w) => `writeRoot: ${w}`),
    ...enf.disallowedTools.map((tool) => resolve(msg`disallowed: ${{ tool }}`)),
    ...(!enf.allowWorkflowControl ? [resolve(msg("no workflow control"))] : []),
  ];
}

/** A project's or a bot's initials. */
export function projectTileMonogram(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s/_-]+/u)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+/u, ""))
    .filter(Boolean);
  if (words.length >= 2)
    return `${[...words[0]!][0] ?? ""}${[...words[1]!][0] ?? ""}`.toUpperCase();
  return [...(words[0] ?? "")].slice(0, 2).join("").toUpperCase() || "?";
}

/**
 * Whether bots can be shown from a computer. Bots need Workflows on: while it is off the server
 * sends an empty run list, which would read as every bot being idle.
 */
export const hasBotsOn = (computer: {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly settings: { readonly botsEnabled: boolean; readonly workflowsEnabled: boolean };
  } | null;
}): boolean =>
  computer.connection.phase === "connected" &&
  computer.serverConfig?.settings.botsEnabled === true &&
  computer.serverConfig.settings.workflowsEnabled;

export type BotThread = Pick<
  OrchestrationV2ThreadProjection["thread"],
  "projectId" | "archivedAt" | "deletedAt"
>;

/** What is known of the thread a bot's pointer names. Only `confirmed` may be opened or asked about. */
export type BotThreadCheck =
  | "unreadable"
  | "none"
  | "deleted"
  | "other-project"
  | "archived"
  | "checking"
  | "confirmed";

export function checkBotThread(p: {
  /** The bot may have a thread that `threadId` does not show. */
  readonly pointerUnreadable: boolean;
  readonly threadId: string | null;
  readonly state: Pick<EnvironmentThreadState, "status" | "confirmed">;
  readonly thread: BotThread | undefined;
  readonly projectId: ProjectId;
}): BotThreadCheck {
  const { state, thread } = p;
  if (p.pointerUnreadable) return "unreadable";
  if (p.threadId === null) return "none";
  if (state.status === "deleted" || thread?.deletedAt) return "deleted";
  if (thread && thread.projectId !== p.projectId) return "other-project";
  if (thread?.archivedAt) return "archived";
  return thread && state.status === "live" && state.confirmed ? "confirmed" : "checking";
}

/** Why a bot's chat can't be opened, or null when it can. */
export function botChatLock(
  p: {
    readonly connected: boolean;
    /** The bot's files are being read again, so its pointer may be about to change. */
    readonly refreshing: boolean;
    readonly check: BotThreadCheck;
    /** Reading the thread failed, so `checking` will not settle by itself. */
    readonly failed: boolean;
  },
  resolve: M = mSource,
): string | null {
  if (!p.connected) return resolve(msg("This computer is offline."));
  switch (p.check) {
    case "unreadable":
      return resolve(msg("Could not read which chat is this bot's."));
    case "none":
      return resolve(msg("No chat yet. This bot's first mission starts one."));
    case "deleted":
      return resolve(msg("This bot's chat no longer exists."));
    case "other-project":
      return resolve(msg("This bot's chat belongs to another project."));
    case "archived":
      return resolve(msg("This bot's chat is archived."));
    case "checking":
      return p.failed
        ? resolve(msg("Could not check this bot's chat."))
        : resolve(msg("Checking this bot's chat…"));
    case "confirmed":
      return p.refreshing ? resolve(msg("Checking this bot's chat…")) : null;
  }
}
