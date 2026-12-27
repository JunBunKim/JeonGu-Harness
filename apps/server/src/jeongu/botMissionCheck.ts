import { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { WorkflowReviewCheck } from "@t3tools/contracts/workflow";
import type { BotTeamSettings } from "@t3tools/shared/botTeamSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { RunContext, step } from "../workflows/workflow.ts";
import { agent } from "../workflows/workflowAgent.ts";
import {
  type AgentModel,
  assertDifferentFamily,
  EFFORT_KEY,
  modelFamilyOf,
} from "../workflows/WorkflowAgents.ts";
import { botDraftCheckLabel, computeDraftDigest } from "./botDraftCheck.ts";
import { BotDraftCandidate, sealBotDraftCandidate } from "./botDraftDelivery.ts";
import type { BotMissionHost } from "./BotMissionHost.ts";
import { claimCheckLaunch, listDraft, roundDir } from "./botMissionFiles.ts";
import type { BotMission } from "./botMissionInput.ts";
import { computeReviewRevisionHash } from "./workflowReview.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import { CriticVerdictSchema, runGatedCritic } from "./workflowTeamHelpers.ts";

type Maker = BotTeamSettings["makers"][number];
type Host = BotMissionHost["Service"];

const Sealed = Schema.Struct({
  candidate: BotDraftCandidate,
  draftDigest: Schema.String,
  /** What the review card, the check's record and the Critic's record all name this draft by. */
  revisionHash: Schema.String,
});
export type SealedDraft = typeof Sealed.Type;

const CheckOutcome = Schema.Struct({
  outcome: Schema.Literals([
    "passed",
    "failed",
    "did_not_finish",
    "check_files_changed",
    "refused",
    "out_of_date",
  ]),
  detail: Schema.String,
});
export type CheckOutcome = typeof CheckOutcome.Type;
const OutcomeJson = Schema.fromJsonString(CheckOutcome);
const encodeOutcome = Schema.encodeEffect(OutcomeJson);
const decodeOutcome = Schema.decodeEffect(OutcomeJson);

const Reviewer = Schema.Struct({
  makerFamily: Schema.String,
  model: Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.Array(ProviderOptionSelection),
  }),
});

const SEAL_PROBLEMS: Record<string, string> = {
  UNSAFE_PATH: "The bot may not deliver this file:",
  DUPLICATE_TARGET: "Two draft files are for the same place:",
  MISSING_FILE: "A draft file is missing:",
};

/** `model` with an effort the reviewer and maker steps insist on, unless it names its own. */
export const withEffort = (model: AgentModel): AgentModel => {
  const id = EFFORT_KEY[modelFamilyOf(null, model.instanceId, model.model) ?? "claude"];
  const options = Array.isArray(model.options) ? model.options : [];
  if (options.some((option) => option.id === id)) return model;
  const value = /sonnet|haiku/i.test(model.model) ? "medium" : "high";
  return { ...model, options: [...options, { id, value }] };
};

export const reviewCoverage = (projectRoot: string, { candidate }: SealedDraft) => ({
  projectRoot,
  items: candidate.targets.map(({ stagedPath, targetPath }) => ({ path: stagedPath, targetPath })),
});

/** Fixes a round's exact draft before anything judges it, or says why it can't be delivered. */
export const sealRound = (
  { projectRoot, checkFiles }: BotMission,
  maker: Maker,
  host: Host,
  runId: string,
  round: number,
) =>
  step(
    `seal-r${round}`,
    { returns: Schema.Union([Sealed, Schema.Struct({ refused: Schema.String })]) },
    Effect.gen(function* () {
      const paths = yield* listDraft(projectRoot, runId, round);
      if (paths === null) return { refused: "The draft holds too many files to review." };
      const items = paths.map((path) => ({ path, targetPath: path }));
      const stagingDir = roundDir(runId, round);
      // Before sealing, so a check that reads the same digest later judged the bytes sealed here.
      const draftDigest = yield* computeDraftDigest(`${projectRoot}/${stagingDir}`, items);
      const candidate = yield* sealBotDraftCandidate({
        projectRoot,
        stagingDir,
        items,
        allowedWriteRoots: maker.writeRoots,
        checkFiles,
        nestedProjectRoots: yield* host.projectRoots,
      });
      const sealed = { candidate, draftDigest, revisionHash: "" };
      const coverage = reviewCoverage(projectRoot, sealed);
      return { ...sealed, revisionHash: yield* computeReviewRevisionHash(coverage) };
    }).pipe(
      Effect.catchTags({
        BotDraftCheckStop: (stop) =>
          stop.outcome === "refused" ? Effect.succeed({ refused: stop.reason }) : Effect.fail(stop),
        WorkflowTeamError: (error) => {
          const problem = SEAL_PROBLEMS[error.code];
          return problem === undefined
            ? Effect.fail(error)
            : Effect.succeed({ refused: `${problem} ${error.subject}` });
        },
      }),
    ),
  );

export const makerStepName = (round: number) => `maker-r${round}`;
export const checkStepName = (round: number, attempt: number) => `check-r${round}-a${attempt}`;
export const criticStepName = (round: number, attempt: number) => `critic-r${round}-a${attempt}`;

/** Runs the team's check on a sealed draft once. A restart in the middle ends it unfinished. */
export const checkRound = Effect.fn("botMission.checkRound")(function* (
  { projectRoot, settings, checkFiles }: BotMission,
  maker: Maker,
  host: Host,
  sealed: SealedDraft,
  round: number,
  attempt: number,
) {
  const run = yield* RunContext;
  const name = checkStepName(round, attempt);
  const { stagingDir, targets } = sealed.candidate;
  return yield* step(
    name,
    { returns: CheckOutcome },
    Effect.gen(function* () {
      // One row holds the whole result, so it is either all there after a restart or not at all.
      const settle = Effect.fnUntraced(function* (
        result: CheckOutcome,
        exitCode: number | null,
        mutatedDuringCheck: boolean,
      ) {
        yield* run.recordStepAudit({
          runId: run.runId,
          stepName: name,
          role: "cli",
          executedModel: null,
          executedFamily: null,
          excludedFamily: null,
          readOnly: false,
          threadInherited: false,
          structuredVerdictJson: yield* encodeOutcome(result),
          checkedRevisionHash: mutatedDuringCheck ? null : sealed.revisionHash,
          mutatedDuringCheck,
          exitCode,
        });
        return result;
      });
      // Read first: once the mark below is made, this attempt never gets another try.
      const nestedProjectRoots = yield* host.projectRoots;
      if (!(yield* claimCheckLaunch(projectRoot, run.runId, round, attempt))) {
        // It may have ended just before the restart. Its recorded result then stands.
        const recorded = (yield* run.listStepAudits).find((row) => row.stepName === name);
        if (recorded) return yield* decodeOutcome(recorded.structuredVerdictJson ?? "");
        const detail = "The check was interrupted before it finished. Use Recheck to run it again.";
        return yield* settle({ outcome: "did_not_finish", detail }, null, false);
      }
      const { outcome, exitCode, detail, draftDigest } = yield* host.runCheck({
        projectRoot,
        stagingDir: `${projectRoot}/${stagingDir}`,
        items: targets.map(({ targetPath }) => ({ path: targetPath, targetPath })),
        allowedWriteRoots: maker.writeRoots,
        check: settings.check,
        checkFiles,
        nestedProjectRoots,
      });
      const isStale = draftDigest !== "" && draftDigest !== sealed.draftDigest;
      return yield* settle(
        isStale
          ? { outcome: "out_of_date", detail: "The draft changed after it was handed in." }
          : { outcome, detail },
        exitCode,
        isStale || (outcome === "failed" && exitCode === 0),
      );
    }),
  );
});

/** An independent verdict from another model family, asked for only once the check has passed. */
export const reviewRound = Effect.fn("botMission.reviewRound")(function* (
  { projectId, projectRoot, settings }: BotMission,
  host: Host,
  request: string,
  sealed: SealedDraft,
  check: CheckOutcome,
  round: number,
  attempt: number,
) {
  const run = yield* RunContext;
  const files = sealed.candidate.targets.map((t) => `- ${t.stagedPath} (for ${t.targetPath})`);
  const critic = {
    project: projectId,
    coverage: reviewCoverage(projectRoot, sealed),
    brief: [
      "Review these draft files against the request. Read them yourself and judge only what they say. Answer `pass` only if they do what was asked and you found nothing wrong, `warn` for smaller problems and `fail` for serious ones.",
      `The request:\n${request}`,
      `The draft files, not yet in the project:\n${files.join("\n")}`,
      `The project's check command passed on them:\n${check.detail.slice(0, 1_000)}`,
    ].join("\n\n"),
  };
  // The gate reads live records, so it is a step: a replay on the way to a half-done delivery must
  // get there even when they are gone.
  const { makerFamily, model } = yield* step(
    `reviewer-r${round}-a${attempt}`,
    { returns: Reviewer },
    Effect.gen(function* () {
      const maker = (yield* run.listStepAudits).find(
        (row) => row.stepName === makerStepName(round),
      );
      // Makers only launch on Claude. Without this round's own record, delivery refuses the draft.
      const makerFamily = maker?.executedFamily ?? "claude";
      const chosen = withEffort(settings.reviewer.model ?? (yield* host.defaultReviewer));
      yield* assertDifferentFamily(makerFamily, chosen).pipe(
        Effect.mapError((cause) => new RoomDomainError({ problem: cause.reason, cause })),
      );
      const checks = [{ stepName: checkStepName(round, attempt) }];
      const gate = yield* runGatedCritic({
        checks,
        makerFamily,
        critic: { ...critic, model: chosen },
      }).pipe(Effect.provideService(RunContext, run));
      if (gate.skipped)
        return yield* new RoomDomainError({ problem: "The check did not pass, so no review ran." });
      const options = Array.isArray(chosen.options) ? chosen.options : [];
      return { makerFamily, model: { ...chosen, options } };
    }),
  );
  const { value } = yield* agent(criticStepName(round, attempt), {
    ...critic,
    model,
    excludeFamily: makerFamily,
    rolePolicy: {
      readOnly: true,
      allowDelegation: false,
      allowWorkflowControl: false,
      disableAutoMemory: true,
    },
    returns: CriticVerdictSchema,
  });
  return value;
});
export type CriticVerdict = typeof CriticVerdictSchema.Type;

/** The card's rows. The server fills in each row's status from its own records. */
export const reviewChecks = (
  { settings }: BotMission,
  check: CheckOutcome,
  critic: CriticVerdict | null,
  round: number,
  attempt: number,
): ReadonlyArray<WorkflowReviewCheck> => [
  {
    label: botDraftCheckLabel(check.outcome, settings.check.mode),
    stepName: checkStepName(round, attempt),
    provenance: "cli",
    status:
      check.outcome === "passed" ? "pass" : check.outcome === "did_not_finish" ? "warn" : "fail",
    detail: check.detail,
  },
  ...(critic === null
    ? []
    : [
        {
          label: "Independent review",
          stepName: criticStepName(round, attempt),
          provenance: "blind_critic" as const,
          status: critic.verdict,
          detail: critic.summary,
        },
      ]),
];
