import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";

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

const textOrNull = (value: unknown): string | null => (isText(value) ? value : null);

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
