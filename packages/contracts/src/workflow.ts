import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { IssueRef } from "./issue.ts";
import { ProviderOptionSelection } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { PullRequestRef } from "./pullRequest.ts";

export const WorkflowRunStatus = Schema.Literals([
  "running",
  "waiting",
  "paused",
  "completed",
  "stopped",
  /** Ended by the workflow as not its to do. Lists leave these out unless asked. */
  "skipped",
  "cancelled",
]);
export type WorkflowRunStatus = typeof WorkflowRunStatus.Type;

/**
 * The one thing a run is about, as the workflow declared it: an issue, a pull request, a thread
 * or a web address. Its `kind`, `key` and `address` read as a `WorkflowRunReference`'s.
 */
export const WorkflowRunSubject = Schema.Struct({
  kind: Schema.String,
  key: Schema.String,
  address: Schema.Json,
  /** Empty until something that touched it knew its title. */
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
});
export type WorkflowRunSubject = typeof WorkflowRunSubject.Type;

/**
 * Where a run is, in a line: how many of its steps finished and failed, and the step it is on
 * now. Lists draw progress from it without reading each run's steps.
 */
export const WorkflowRunProgress = Schema.Struct({
  done: Schema.Number,
  failed: Schema.Number,
  /** The step started last, with what kind it is and where it stands. */
  step: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.String,
      status: Schema.String,
      startedAt: Schema.String,
    }),
  ),
});
export type WorkflowRunProgress = typeof WorkflowRunProgress.Type;

export const WorkflowRun = Schema.Struct({
  runId: Schema.String,
  workflow: Schema.String,
  version: Schema.Number,
  title: Schema.String,
  status: WorkflowRunStatus,
  /** Why it is paused, what it waits on, or how it ended. */
  detail: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.Json),
  /** How many times in a row it has been paused by a failing step. */
  pauses: Schema.Number,
  /** Its version is no longer registered, so it cannot go on until that version is back. */
  retired: Schema.Boolean,
  /** When a paused run is resumed without anyone asking; null when it waits for a person. */
  resumesAt: Schema.NullOr(Schema.String),
  /** The run that invoked this one and waits for it; null for a run started by itself. */
  parentRunId: Schema.NullOr(Schema.String),
  /** The step of that run this one was invoked as. */
  parentStep: Schema.NullOr(Schema.String),
  /** What the workflow tagged the run with, for filtering. Absent for a run with no tags. */
  tags: Schema.optional(Schema.Array(Schema.String)),
  /** Bounded prompt summary (<= 512 chars) derived from input_json. Absent when input has no prompt. */
  promptSummary: Schema.optional(Schema.String),
  /** What the run is about. Absent for a run that declared nothing. */
  subject: Schema.optional(WorkflowRunSubject),
  /** In lists only: where the run is. Absent for a run with no steps yet. */
  progress: Schema.optional(WorkflowRunProgress),
  startedAt: Schema.String,
  updatedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
});
export type WorkflowRun = typeof WorkflowRun.Type;

export const WorkflowStep = Schema.Struct({
  name: Schema.String,
  // A sleep's `detail` is when it wakes, as an ISO time. A `queue` step waits for a place in a pool.
  kind: Schema.Literals(["step", "wait", "agent", "ask", "sleep", "queue"]),
  status: Schema.Literals(["running", "completed", "failed"]),
  attempts: Schema.Number,
  detail: Schema.NullOr(Schema.String),
  /** The thread an agent step ran in. */
  threadId: Schema.NullOr(Schema.String),
  /** The linked environment that thread is in; null when it is this one. */
  environmentId: Schema.NullOr(Schema.String),
  /** What it produced: a step's value, an agent's data or reply, the answer to a question. */
  result: Schema.NullOr(Schema.Json),
  /** What an agent said in closing, when its result is data and not that reply. */
  said: Schema.NullOr(Schema.String),
  /** For a `queue` step still waiting, how many asked for a place in its pool before it. */
  ahead: Schema.optional(Schema.Number),
  startedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
});
export type WorkflowStep = typeof WorkflowStep.Type;

/** A question a run asked. Answer it with a signal to its run and name. */
export const WorkflowQuestion = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  /** What `ask` was given: a title, the choices, and data to lay out. */
  request: Schema.Json,
  /** The kind of question its workflow declared for it. Absent for a question asked without one. */
  kind: Schema.optional(Schema.String),
  askedAt: Schema.String,
  /** The run's latest agent thread, for talking it through before answering. */
  thread: Schema.NullOr(
    Schema.Struct({ threadId: Schema.String, environmentId: Schema.NullOr(Schema.String) }),
  ),
});
export type WorkflowQuestion = typeof WorkflowQuestion.Type;

/**
 * An open question as a person's client is told of it. `WorkflowQuestion` is also what
 * `t3_workflow` shows a model, so what only a client needs is added here.
 */
export const WorkflowOpenQuestion = Schema.Struct({
  ...WorkflowQuestion.fields,
  /** This asking of it: asked again, it has another. Absent from an older server. */
  askingId: Schema.optional(Schema.String),
});
export type WorkflowOpenQuestion = typeof WorkflowOpenQuestion.Type;

/** Where a workflow takes requests. `path` holds the hook's secret. */
export const WorkflowHook = Schema.Struct({
  workflow: Schema.String,
  name: Schema.String,
  path: Schema.String,
});
export type WorkflowHook = typeof WorkflowHook.Type;

/** What a client shows of workflows: recent runs, newest first, and the questions still open. */
/** A workflow this server has registered, at its newest version, and what starts it. */
export const WorkflowSummary = Schema.Struct({
  name: Schema.String,
  version: Schema.Number,
  /** In words: "every 1h", "daily at 09:00", "webhook issues". Empty when only started by hand. */
  triggers: Schema.Array(Schema.String),
  /** The kinds of question it declares, in that order, each with its label. Absent when none. */
  asks: Schema.optional(Schema.Array(Schema.Struct({ kind: Schema.String, label: Schema.String }))),
});
export type WorkflowSummary = typeof WorkflowSummary.Type;

/** Something wrong with the definitions: in `file` when it is one file's, at `line` when it names one. */
export const WorkflowDefinitionProblem = Schema.Struct({
  message: Schema.String,
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
});
export type WorkflowDefinitionProblem = typeof WorkflowDefinitionProblem.Type;

/** Which loading of the definitions file is running, and what is wrong with the file now. */
export const WorkflowDefinitionState = Schema.Struct({
  /** Goes up whenever the file is loaded or found wrong, so a client knows to read it again. */
  revision: Schema.Number,
  /** Why the file on disk is not what runs. The last version that loaded keeps running. */
  problem: Schema.NullOr(Schema.String),
});

export const WorkflowDefinitionFile = Schema.Struct({
  name: Schema.String,
  /** The file as it is on disk, which is not what runs while it has problems. */
  source: Schema.String,
  /** The workflows its last good version defines, each as `name@version`. */
  workflows: Schema.Array(Schema.String),
  problems: Schema.Array(WorkflowDefinitionProblem),
});
export type WorkflowDefinitionFile = typeof WorkflowDefinitionFile.Type;

/** The files that define this server's workflows. */
export const WorkflowDefinitionFiles = Schema.Struct({
  /** The folder the files are in. */
  directory: Schema.String,
  /** The server was pointed at one file: no file can be added beside it or taken away. */
  single: Schema.Boolean,
  files: Schema.Array(WorkflowDefinitionFile),
  /** What is wrong between files, such as one workflow defined in two of them. */
  problems: Schema.Array(WorkflowDefinitionProblem),
  ...WorkflowDefinitionState.fields,
});
export type WorkflowDefinitionFiles = typeof WorkflowDefinitionFiles.Type;

export const WorkflowDefinitionGetInput = Schema.Struct({});
/** A file by its name in the folder. Saving a name that is not there yet makes the file. */
export const WorkflowDefinitionSaveInput = Schema.Struct({
  name: Schema.String,
  source: Schema.String,
});
export const WorkflowDefinitionDeleteInput = Schema.Struct({ name: Schema.String });
export const WorkflowDefinitionChangeResult = Schema.Struct({
  /** The file was written or deleted. */
  changed: Schema.Boolean,
  /** Empty when the change is what runs now. With `changed`, why it does not run yet. */
  problems: Schema.Array(WorkflowDefinitionProblem),
});
export type WorkflowDefinitionChangeResult = typeof WorkflowDefinitionChangeResult.Type;

/**
 * What waits on a person that the list leaves out: it holds only the newest runs paused or with a
 * question open. `WorkflowCounts` counts them all.
 */
export const WorkflowRunsUnlisted = Schema.Struct({
  runs: Schema.Number,
  questions: Schema.Number,
});
export type WorkflowRunsUnlisted = typeof WorkflowRunsUnlisted.Type;

export const WorkflowRunsSnapshot = Schema.Struct({
  workflows: Schema.Array(WorkflowSummary),
  /** In a list, a large `result` is cut to its first line; the run alone has all of it. */
  runs: Schema.Array(WorkflowRun),
  questions: Schema.Array(WorkflowOpenQuestion),
  definition: Schema.optional(WorkflowDefinitionState),
  /** Absent when the list leaves nothing out. */
  unlisted: Schema.optional(WorkflowRunsUnlisted),
});

export const WorkflowProjectCounts = Schema.Struct({
  needsYou: Schema.Number,
  active: Schema.Number,
  total: Schema.Number,
});
export type WorkflowProjectCounts = typeof WorkflowProjectCounts.Type;

/** How much is going on, for a badge that must not cost a list of runs to keep current. */
export const WorkflowCounts = Schema.Struct({
  /** Open questions and paused runs: what waits on a person. */
  needsYou: Schema.Number,
  /** Runs that have not ended. */
  active: Schema.Number,
  /** Runs there have ever been, so a client knows whether workflows are in use at all. */
  total: Schema.Number,
  /** Per-project counts keyed by canonical root from reserved `project:` tags. Absent when none. */
  byProject: Schema.optional(Schema.Record(Schema.String, WorkflowProjectCounts)),
});
export type WorkflowCounts = typeof WorkflowCounts.Type;
export type WorkflowRunsSnapshot = typeof WorkflowRunsSnapshot.Type;

/** What changed in the runs list since the last frame a watcher was sent. */
export const WorkflowRunsChange = Schema.TaggedStruct("changed", {
  /** Runs new to the list or different from what was last sent. */
  runs: Schema.Array(WorkflowRun),
  /** Runs that left the list. */
  removed: Schema.Array(Schema.String),
  /** Questions newly asked or different from what was last sent. */
  questions: Schema.Array(WorkflowOpenQuestion),
  /** Questions no longer open, by run and question name. */
  closed: Schema.Array(Schema.Struct({ runId: Schema.String, name: Schema.String })),
  /** What the list leaves out now. Absent when it leaves nothing out. */
  unlisted: Schema.optional(WorkflowRunsUnlisted),
});

/**
 * A frame of `workflows.subscribe`: the whole list, or with `changes` asked for, what changed
 * since the last frame. A server older than `changes` ignores it and sends whole lists.
 */
export const WorkflowRunsUpdate = Schema.Union([WorkflowRunsSnapshot, WorkflowRunsChange]);
export type WorkflowRunsUpdate = typeof WorkflowRunsUpdate.Type;

/** The list once `update` is applied, in the order the server lists runs: newest first. */
export function applyWorkflowRunsUpdate(
  snapshot: WorkflowRunsSnapshot | undefined,
  update: WorkflowRunsUpdate,
): WorkflowRunsSnapshot {
  if (!("_tag" in update)) return update;
  const { unlisted: _, ...base } = snapshot ?? { workflows: [], runs: [], questions: [] };
  // Stable sorts, so entries of the same moment keep the order they were sent in.
  const runs = merged(base.runs, update.runs, update.removed, (run) => run.runId).sort(
    (left, right) =>
      left.startedAt === right.startedAt ? 0 : left.startedAt < right.startedAt ? 1 : -1,
  );
  const questions = merged(
    base.questions,
    update.questions,
    update.closed.map(workflowQuestionKey),
    workflowQuestionKey,
  ).sort(
    (left, right) =>
      // As the server orders them, so a question added later sits where a whole list puts it.
      byText(left.askedAt, right.askedAt) ||
      byText(left.runId, right.runId) ||
      byText(left.name, right.name),
  );
  return {
    ...base,
    runs,
    questions,
    ...(update.unlisted === undefined ? {} : { unlisted: update.unlisted }),
  };
}

const byText = (left: string, right: string) => (left === right ? 0 : left < right ? -1 : 1);

/** What names an open question: one run asks one question of a name at a time. */
export const workflowQuestionKey = (question: { readonly runId: string; readonly name: string }) =>
  JSON.stringify([question.runId, question.name]);

/** `held` with `changed` put in place of their earlier versions and `gone` left out. */
function merged<A>(
  held: ReadonlyArray<A>,
  changed: ReadonlyArray<A>,
  gone: ReadonlyArray<string>,
  key: (entry: A) => string,
): Array<A> {
  const fresh = new Map(changed.map((entry) => [key(entry), entry]));
  const left = new Set(gone);
  const kept = held.flatMap((entry) => {
    const id = key(entry);
    if (left.has(id)) return [];
    const next = fresh.get(id);
    fresh.delete(id);
    return [next ?? entry];
  });
  return [...fresh.values(), ...kept];
}

export const WorkflowRunsSubscribeInput = Schema.Struct({
  /** Send what changed after the first list instead of the whole list every time. */
  changes: Schema.optionalKey(Schema.Boolean),
});

export const WorkflowRunGetInput = Schema.Struct({ runId: Schema.String });

export const WorkflowListByTagInput = Schema.Struct({
  tag: Schema.String,
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
});
export type WorkflowListByTagInput = typeof WorkflowListByTagInput.Type;

export const WorkflowRolloverMarker = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  epoch: Schema.Number,
  triggerTokens: Schema.Number,
  thresholdTokens: Schema.Number,
  createdAt: Schema.String,
});
export type WorkflowRolloverMarker = typeof WorkflowRolloverMarker.Type;

export const WorkflowListByTagResult = Schema.Struct({
  runs: Schema.Array(WorkflowRun),
  questions: Schema.Array(WorkflowOpenQuestion),
  nextCursor: Schema.NullOr(Schema.String),
  rollovers: Schema.optional(Schema.Array(WorkflowRolloverMarker)),
  rolloversTruncated: Schema.optional(Schema.Boolean),
  rolloverGaps: Schema.optional(NonNegativeInt),
});
export type WorkflowListByTagResult = typeof WorkflowListByTagResult.Type;

/**
 * Runs whose subject is at the web address `subject`, or is the `issue` or `pullRequest` given:
 * a listing and an item's own view do not always write one item's address the same way.
 */
export const WorkflowRunsAboutInput = Schema.Struct({
  subject: Schema.String,
  issue: Schema.optionalKey(IssueRef),
  pullRequest: Schema.optionalKey(PullRequestRef),
});
export type WorkflowRunsAboutInput = typeof WorkflowRunsAboutInput.Type;
/** Those runs, newest first and 500 at most, with the questions they have open. */
export const WorkflowRunsAbout = Schema.Struct({
  runs: Schema.Array(WorkflowRun),
  questions: Schema.Array(WorkflowOpenQuestion),
});
export type WorkflowRunsAbout = typeof WorkflowRunsAbout.Type;

/**
 * Something a run touched: an issue, a pull request, or a kind added later. `kind` is open, so a
 * client shows a kind it does not know by its title and `url`. `key` is the thing's identity in
 * its kind; `address` is whatever that kind needs to open it.
 */
export const WorkflowRunReference = Schema.Struct({
  ...WorkflowRunSubject.fields,
  /** A word for where it stands, such as `open`, `merged` or `closed`. */
  state: Schema.NullOr(Schema.String),
  /** The steps that touched it, in the order they first did. */
  steps: Schema.Array(Schema.String),
  origin: Schema.Literals(["trigger", "step"]),
});
export type WorkflowRunReference = typeof WorkflowRunReference.Type;

/**
 * The kinds of reference runs record today. `address` is an `IssueRef`, a `PullRequestRef`,
 * `{ threadId }` or `{ url }`.
 */
export const WorkflowReferenceKind = {
  issue: "issue",
  pullRequest: "pullRequest",
  thread: "thread",
  url: "url",
} as const;
export const WorkflowIssueAddress = IssueRef;
export const WorkflowPullRequestAddress = PullRequestRef;

/** One run with its steps, in the order they started, and what it touched. */
export const WorkflowRunDetail = Schema.Struct({
  run: WorkflowRun,
  steps: Schema.Array(WorkflowStep),
  references: Schema.Array(WorkflowRunReference),
  /** The questions it has open, for a run the list leaves out. Absent from an older server. */
  questions: Schema.optional(Schema.Array(WorkflowOpenQuestion)),
  /** Summaries of the runs it directly invoked, including runs the list leaves out. */
  children: Schema.optional(Schema.Array(WorkflowRun)),
});
export type WorkflowRunDetail = typeof WorkflowRunDetail.Type;

/** A person's one sending of an answer, for its sender to learn whether it was the one recorded. */
export const WorkflowAnswerSubmission = Schema.Struct({
  /** The asking it answers, as `WorkflowOpenQuestion` named it. */
  askingId: TrimmedNonEmptyString,
  /** Made by the sender, new for each answer it sends and the same for a resend of one. */
  submissionId: TrimmedNonEmptyString,
});
export type WorkflowAnswerSubmission = typeof WorkflowAnswerSubmission.Type;

/** A person's answer to a `WorkflowQuestion`: one of its choices and, if they gave one, why. */
export const WorkflowAnswerInput = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  choice: Schema.String,
  reason: Schema.optional(Schema.String),
  revisionHash: Schema.optional(Schema.String),
  /** Without it, as from an older client, an answer that was not recorded fails. */
  submission: Schema.optional(WorkflowAnswerSubmission),
});
export type WorkflowAnswerInput = typeof WorkflowAnswerInput.Type;

/**
 * What became of an answer. `recorded`: this call answered the question. `already_recorded`: this
 * submission did, in an earlier call. `not_open`: the asking is closed, or never was open, and this
 * submission did not answer it; nothing is said of what closed it.
 */
export const WorkflowAnswerDisposition = Schema.Literals([
  "recorded",
  "already_recorded",
  "not_open",
]);
export type WorkflowAnswerDisposition = typeof WorkflowAnswerDisposition.Type;

/**
 * A `submission` is told what became of it. Without one the reply is nothing, the only success an
 * older client can read. An older server ignores `submission` and says nothing win or lose, so
 * nothing confirms no answer.
 */
export const WorkflowAnswerResult = Schema.Union([
  Schema.Struct({ disposition: WorkflowAnswerDisposition }),
  Schema.Void,
]);
export type WorkflowAnswerResult = typeof WorkflowAnswerResult.Type;

export const WorkflowRehashQuestionInput = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
});

export const WorkflowRehashQuestionResult = Schema.Struct({
  revisionHash: Schema.String,
});

export const WorkflowStartInput = Schema.Struct({
  projectId: ProjectId,
  prompt: Schema.String,
  idempotencyKey: Schema.String,
});
export type WorkflowStartInput = typeof WorkflowStartInput.Type;

export const WorkflowStartResult = Schema.Struct({
  runId: Schema.String,
});
export type WorkflowStartResult = typeof WorkflowStartResult.Type;

export const WorkflowAppendRoomNoteInput = Schema.Struct({
  projectId: ProjectId,
  note: Schema.String,
  botId: Schema.optional(Schema.String),
  threadId: Schema.optional(ThreadId),
});
export type WorkflowAppendRoomNoteInput = typeof WorkflowAppendRoomNoteInput.Type;

export const WorkflowAppendRoomNoteResult = Schema.Struct({
  at: Schema.String,
  path: Schema.String,
});
export type WorkflowAppendRoomNoteResult = typeof WorkflowAppendRoomNoteResult.Type;

export const WorkflowEnforcementTier = Schema.Literals([
  "host_enforced",
  "detect_and_stop",
  "advisory",
  "unsupported",
]);
export type WorkflowEnforcementTier = typeof WorkflowEnforcementTier.Type;

export const WorkflowEnforcementStatus = Schema.Struct({
  openQuestions: Schema.optional(Schema.Array(WorkflowOpenQuestion)),
  tier: WorkflowEnforcementTier,
  label: Schema.String,
  detail: Schema.String,
  driver: Schema.NullOr(Schema.String),
  readOnly: Schema.Boolean,
  writeRoots: Schema.Array(Schema.String),
  disallowedTools: Schema.Array(Schema.String),
  allowDelegation: Schema.Boolean,
  allowWorkflowControl: Schema.Boolean,
});
export type WorkflowEnforcementStatus = typeof WorkflowEnforcementStatus.Type;

export const WorkflowGetThreadEnforcementInput = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
});
export type WorkflowGetThreadEnforcementInput = typeof WorkflowGetThreadEnforcementInput.Type;

export const WorkflowSetupCoordinatorPreset = Schema.Literals(["default", "fast-gemini"]);
export type WorkflowSetupCoordinatorPreset = typeof WorkflowSetupCoordinatorPreset.Type;

export const WorkflowSetupMakerBlueprint = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  job: Schema.String,
  writeRoots: Schema.Array(Schema.String),
});
export type WorkflowSetupMakerBlueprint = typeof WorkflowSetupMakerBlueprint.Type;

export const WorkflowSetupTeamBlueprint = Schema.Struct({
  coordinatorPreset: WorkflowSetupCoordinatorPreset,
  makers: Schema.Array(WorkflowSetupMakerBlueprint),
  blindCriticEnabled: Schema.Boolean,
  cliCheckCommand: Schema.optional(Schema.String),
  cliCheckArgs: Schema.optional(Schema.Array(Schema.String)),
});
export type WorkflowSetupTeamBlueprint = typeof WorkflowSetupTeamBlueprint.Type;

const BotTeamModel = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  // Not `ProviderOptionSelections`: its legacy object form drops values it can't use in silence.
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
});

/** The contents of `team/settings.json`. */
export const BotTeamSettings = Schema.Struct({
  version: Schema.Literal(1),
  coordinator: Schema.Struct({ preset: WorkflowSetupCoordinatorPreset }),
  makers: Schema.Array(
    Schema.Struct({
      ...WorkflowSetupMakerBlueprint.fields,
      model: Schema.optional(BotTeamModel),
    }),
  ),
  check: Schema.Struct({
    mode: Schema.Literals(["scoped_copy", "git_worktree", "direct_draft"]),
    command: Schema.String,
    args: Schema.Array(Schema.String),
    files: Schema.Array(Schema.String),
    roots: Schema.optional(Schema.Array(Schema.String)),
  }),
  reviewer: Schema.Struct({ enabled: Schema.Boolean, model: Schema.optional(BotTeamModel) }),
});
export type BotTeamSettings = typeof BotTeamSettings.Type;

export const WorkflowScanWorkspaceForSetupInput = Schema.Struct({
  projectId: ProjectId,
});
export type WorkflowScanWorkspaceForSetupInput = typeof WorkflowScanWorkspaceForSetupInput.Type;

export const WorkflowScanWorkspaceForSetupResult = Schema.Struct({
  projectId: ProjectId,
  projectRoot: Schema.String,
  workflowName: Schema.String,
  workflowFileName: Schema.String,
  existingWorkflowSource: Schema.NullOr(Schema.String),
  isGitRepo: Schema.Boolean,
  missingGitignoreEntries: Schema.Array(Schema.String),
  hasDecisionsMd: Schema.Boolean,
  decisionsExcerpt: Schema.NullOr(Schema.String),
  activeHolds: Schema.Array(Schema.String),
  scanWarnings: Schema.Array(Schema.String),
  detectedCheckers: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      command: Schema.String,
      args: Schema.Array(Schema.String),
    }),
  ),
  hasTeamJson: Schema.Boolean,
  configuredWorkflowName: Schema.NullOr(Schema.String),
  activeBots: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      job: Schema.String,
      primary: Schema.Boolean,
      paused: Schema.Boolean,
      writeRoots: Schema.Array(Schema.String),
    }),
  ),
  retiredBots: Schema.Array(
    Schema.Struct({
      archiveId: Schema.String,
      botId: Schema.String,
      name: Schema.NullOr(Schema.String),
      retiredAt: Schema.String,
      hasWorkflowSnapshot: Schema.Boolean,
    }),
  ),
});
export type WorkflowScanWorkspaceForSetupResult = typeof WorkflowScanWorkspaceForSetupResult.Type;

export const WorkflowApplyTeamBlueprintInput = Schema.Struct({
  projectId: ProjectId,
  blueprint: WorkflowSetupTeamBlueprint,
  expectedScriptSha256: Schema.String,
});
export type WorkflowApplyTeamBlueprintInput = typeof WorkflowApplyTeamBlueprintInput.Type;

export const WorkflowApplyTeamBlueprintResult = Schema.Struct({
  workflowName: Schema.String,
  workflowFileName: Schema.String,
  scriptSha256: Schema.String,
  writtenFiles: Schema.Array(Schema.String),
  backupDir: Schema.NullOr(Schema.String),
  gitignoreAdded: Schema.Array(Schema.String),
});
export type WorkflowApplyTeamBlueprintResult = typeof WorkflowApplyTeamBlueprintResult.Type;

export const BotTeamCheckFile = Schema.Struct({ path: Schema.String, sha256: Schema.String });
export type BotTeamCheckFile = typeof BotTeamCheckFile.Type;

/** Whether a project's live team is what a person accepted on this computer, paused bots aside. */
export const BotTeamVerification = Schema.Union([
  Schema.Struct({ status: Schema.Literal("none"), revision: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("changed"),
    reasons: Schema.Array(Schema.String),
    revision: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("accepted"),
    settings: BotTeamSettings,
    checkFiles: Schema.Array(BotTeamCheckFile),
    revision: Schema.String,
  }),
]);
export type BotTeamVerification = typeof BotTeamVerification.Type;

export const WorkflowInspectBotTeamInput = Schema.Struct({
  projectId: ProjectId,
  /** Settings a person may accept next. Raw, like the ones to accept below. */
  settings: Schema.optional(Schema.Unknown),
});
export type WorkflowInspectBotTeamInput = typeof WorkflowInspectBotTeamInput.Type;

export const WorkflowInspectBotTeamResult = Schema.Struct({
  verification: BotTeamVerification,
  /** The proposed settings' check files, to show and send back when accepting. */
  checkFiles: Schema.Array(BotTeamCheckFile),
  /** Why the proposed settings can't be accepted. */
  problems: Schema.Array(Schema.String),
  /** The project's settings at that revision, accepted or not, when they can be read. */
  liveSettings: Schema.optional(BotTeamSettings),
});
export type WorkflowInspectBotTeamResult = typeof WorkflowInspectBotTeamResult.Type;

export const WorkflowAcceptBotTeamInput = Schema.Struct({
  projectId: ProjectId,
  /**
   * `BotTeamSettings`, sent raw: decoding here would drop an unknown field in silence, and the
   * server refuses one by name.
   */
  settings: Schema.Unknown,
  /** The verification revision that was on screen. */
  expectedRevision: Schema.String,
  reviewedCheckFiles: Schema.Array(BotTeamCheckFile),
});
export type WorkflowAcceptBotTeamInput = typeof WorkflowAcceptBotTeamInput.Type;

export const WorkflowSetBotPausedInput = Schema.Struct({
  projectId: ProjectId,
  botId: Schema.String,
  paused: Schema.Boolean,
});
export type WorkflowSetBotPausedInput = typeof WorkflowSetBotPausedInput.Type;

export const WorkflowSetBotPausedResult = Schema.Struct({
  botId: Schema.String,
  paused: Schema.Boolean,
});
export type WorkflowSetBotPausedResult = typeof WorkflowSetBotPausedResult.Type;

/** Starts a read-only chat that designs a project's bot team. */
export const WorkflowStartSetupConsultationInput = Schema.Struct({
  projectId: ProjectId,
  prompt: Schema.optional(Schema.String),
  /** Left out, the server picks a Claude account, where it enforces read-only itself. */
  modelSelection: Schema.optional(ModelSelection),
  /** The person agreed to a provider that can't fully enforce read-only. */
  allowAdvisoryReadOnly: Schema.optional(Schema.Boolean),
});
export type WorkflowStartSetupConsultationInput = typeof WorkflowStartSetupConsultationInput.Type;

export const WorkflowSetupConsultationThread = Schema.Struct({ threadId: ThreadId });

export const SetupConsultationSummary = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  createdAt: Schema.String,
  allowAdvisoryReadOnly: Schema.Boolean,
});
export type SetupConsultationSummary = typeof SetupConsultationSummary.Type;

/**
 * A team an agent proposed in a setup chat, as shown there. It rides on a `system_notice`, so a
 * build without it shows the notice's text. Only a person's session answers it.
 */
export const TeamSetupProposal = Schema.Struct({
  proposalId: Schema.String,
  /** A fork shows this card too, but only this thread can answer it. */
  originatingThreadId: ThreadId,
  projectId: ProjectId,
  summary: Schema.String,
  /** The settings in the project now. `null` when it has none, or none that can be read. */
  beforeSettings: Schema.NullOr(BotTeamSettings),
  proposedSettings: BotTeamSettings,
  enforcementBadges: Schema.Array(
    Schema.Struct({
      botId: Schema.String,
      name: Schema.String,
      tier: WorkflowEnforcementTier,
      label: Schema.String,
      detail: Schema.String,
    }),
  ),
  /** Set when the check may never look at the draft. Show it prominently. */
  directDraftWarning: Schema.NullOr(Schema.String),
  checkFiles: Schema.Array(BotTeamCheckFile),
  expectedRevision: Schema.String,
  status: Schema.Literals(["pending", "accepted", "declined", "superseded"]),
  supersededByProposalId: Schema.optional(Schema.String),
});
export type TeamSetupProposal = typeof TeamSetupProposal.Type;

export const WorkflowAnswerTeamSetupProposalInput = Schema.Struct({
  originatingThreadId: ThreadId,
  projectId: ProjectId,
  proposalId: Schema.String,
  action: Schema.Literals(["accept", "decline"]),
  /** The card's own `expectedRevision`, as it was on screen. */
  expectedRevision: Schema.String,
});
export type WorkflowAnswerTeamSetupProposalInput = typeof WorkflowAnswerTeamSetupProposalInput.Type;

export const WorkflowAnswerTeamSetupProposalResult = TeamSetupProposal.mapFields(
  Struct.pick(["status"]),
);

export const WorkflowListSetupConsultationsInput = Schema.Struct({ projectId: ProjectId });

export const WorkflowRetireBotInput = Schema.Struct({
  projectId: ProjectId,
  botId: Schema.String,
  /** Ignored: workflow files stay as they are. The legacy Setup form still sends it. */
  archiveWorkflow: Schema.optional(Schema.Boolean),
});
export type WorkflowRetireBotInput = typeof WorkflowRetireBotInput.Type;

export const WorkflowRetireBotResult = Schema.Struct({
  archiveId: Schema.String,
  botId: Schema.String,
  archivePath: Schema.String,
  workflowArchived: Schema.Boolean,
});
export type WorkflowRetireBotResult = typeof WorkflowRetireBotResult.Type;

export const WorkflowRestoreRetiredBotInput = Schema.Struct({
  projectId: ProjectId,
  archiveId: Schema.String,
  /** Ignored, like `archiveWorkflow`. */
  restoreWorkflow: Schema.optional(Schema.Boolean),
});
export type WorkflowRestoreRetiredBotInput = typeof WorkflowRestoreRetiredBotInput.Type;

export const WorkflowRestoreRetiredBotResult = Schema.Struct({
  archiveId: Schema.String,
  botId: Schema.String,
  restoredPath: Schema.String,
  workflowRestored: Schema.Boolean,
});
export type WorkflowRestoreRetiredBotResult = typeof WorkflowRestoreRetiredBotResult.Type;

export const WorkflowRunResumeInput = Schema.Struct({ runId: Schema.String });

export const WorkflowRunCancelInput = Schema.Struct({
  runId: Schema.String,
  reason: Schema.optional(Schema.String),
});

export class WorkflowRequestError extends Schema.TaggedError<WorkflowRequestError>()(
  "WorkflowRequestError",
  { message: Schema.String },
) {}

export const WorkflowReviewMark = Schema.Struct({
  at: Schema.optional(Schema.String),
  frame: Schema.optional(Schema.Number),
  label: Schema.String,
  severity: Schema.Literals(["info", "warn", "fail"]),
});
export type WorkflowReviewMark = typeof WorkflowReviewMark.Type;

export const WorkflowReviewItem = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  targetPath: Schema.optional(Schema.String),
  label: Schema.String,
  status: Schema.Literals(["changed", "unchanged", "flagged"]),
  before: Schema.optional(Schema.String),
  marks: Schema.optional(Schema.Array(WorkflowReviewMark)),
});
export type WorkflowReviewItem = typeof WorkflowReviewItem.Type;

export const WorkflowReviewPinnedInput = Schema.Struct({
  path: Schema.String,
  label: Schema.optional(Schema.String),
});
export type WorkflowReviewPinnedInput = typeof WorkflowReviewPinnedInput.Type;

export const WorkflowReviewCheckCoverage = Schema.Literals([
  "current",
  "earlier_version",
  "unknown",
]);
export type WorkflowReviewCheckCoverage = typeof WorkflowReviewCheckCoverage.Type;
export const WorkflowReviewCheckEnforcementTier = Schema.Literals([
  ...WorkflowEnforcementTier.literals,
  "unknown",
]);
export type WorkflowReviewCheckEnforcementTier = typeof WorkflowReviewCheckEnforcementTier.Type;

export const WorkflowReviewCheck = Schema.Struct({
  label: Schema.String,
  status: Schema.Literals(["pass", "warn", "fail"]),
  stepName: Schema.optional(Schema.String),
  provenance: Schema.Literals(["cli", "blind_critic", "self_claim"]),
  enforcementTier: Schema.optional(WorkflowReviewCheckEnforcementTier),
  freshThread: Schema.optional(Schema.Boolean),
  coverage: Schema.optional(WorkflowReviewCheckCoverage),
  checkedRevisionHash: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  targetItemId: Schema.optional(Schema.String),
  sourcePath: Schema.optional(Schema.String),
});
export type WorkflowReviewCheck = typeof WorkflowReviewCheck.Type;

export const WorkflowReviewCardData = Schema.Struct({
  version: Schema.Literal(1),
  projectRoot: Schema.String,
  summary: Schema.String,
  producerSteps: Schema.optional(Schema.Array(Schema.String)),
  pinnedInputs: Schema.optional(Schema.Array(WorkflowReviewPinnedInput)),
  items: Schema.Array(WorkflowReviewItem),
  checks: Schema.optional(Schema.Array(WorkflowReviewCheck)),
});
export type WorkflowReviewCardData = typeof WorkflowReviewCardData.Type;
