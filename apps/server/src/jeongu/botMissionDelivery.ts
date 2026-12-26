// oxlint-disable effecttsgo/node-builtin-import -- asks only whether a run's staging folder is there.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { store } from "../workflows/stepServices.ts";
import { type RunEnd, RunContext, step } from "../workflows/workflow.ts";
import { modelFamilyOf } from "../workflows/WorkflowAgents.ts";
import {
  type ApplyBotDraftInput,
  applyVerifiedBotDraft,
  BotDraftCandidate,
} from "./botDraftDelivery.ts";
import { BotDraftDeliveryResult, hasOpenDelivery, type StopReason } from "./botDraftDeliveryLog.ts";
import type { BotMission } from "./botMissionInput.ts";
import type { BotMissionHost } from "./BotMissionHost.ts";
import {
  checkStepName,
  criticStepName,
  makerStepName,
  type SealedDraft,
} from "./botMissionCheck.ts";
import { archiveStagingFolder, stagingFsInternals as S } from "./workflowStagingFs.ts";
import { parseStructuredCriticVerdict } from "./workflowStepAudit.ts";

/** What a run is delivering, kept until it has a result, so a cancelled run can still be undone. */
const underWay = (runId: string) =>
  store.entry(
    `jeongu-bot-mission/delivery/${runId}`,
    Schema.Struct({ round: Schema.Number, candidate: BotDraftCandidate }),
  );

const bindingOf = ({ environmentId, projectId, canonicalProjectRoot }: BotMission) => ({
  environmentId,
  projectId,
  canonicalProjectRoot,
});

const STOPPED: Record<StopReason, string> = {
  candidate_mismatch: "This is not the draft that was reviewed.",
  not_authorized:
    "The approval no longer counts: bots were turned off, the project moved, the mission was cancelled, another project now owns one of its folders, or the approving device lost its permission.",
  check_files_changed:
    "The check files changed after this mission started. Accept the team again in Setup, then start a new mission.",
  audit_missing: "There is no record of a passing check and review for this exact draft.",
  draft_changed: "The draft files changed after they were reviewed.",
  targets_changed: "Files in the project changed after the draft was checked.",
  write_failed: "A file could not be written.",
};
const ISSUES: Record<string, string> = {
  changed_before_delivery: "changed since the draft was checked, left as it is",
  changed_after_delivery_began: "changed during delivery, left as it is",
  backup_missing_or_damaged: "its backup is missing or damaged",
  not_rolled_back: "could not be put back",
};

/** Says in plain words what became of a delivery that did not go through, naming every file. */
export const explainDelivery = (result: Exclude<BotDraftDeliveryResult, { status: "applied" }>) => {
  const outcome = {
    refused: "Nothing was delivered.",
    rolled_back: "The delivery was undone, and the project is as it was.",
    rollback_incomplete:
      "ROLLBACK_INCOMPLETE: the delivery stopped and some files need your attention.",
  }[result.status];
  const files = result.files.map(({ targetPath, issue, backupPath, heldPath }) =>
    [
      `${targetPath}: ${ISSUES[issue]}`,
      ...(backupPath ? [`backup at ${backupPath}`] : []),
      ...(heldPath ? [`a copy is held at ${heldPath}`] : []),
    ].join("; "),
  );
  return [`${outcome} ${STOPPED[result.reason]}`, ...files].join("\n");
};

/** A file that was only busy is put back within moments, so a stuck rollback is tried again first. */
const deliver = (input: ApplyBotDraftInput) =>
  applyVerifiedBotDraft(input).pipe(
    Effect.repeat({
      times: 3,
      schedule: Schedule.spaced("1 second"),
      while: (result) =>
        result.status === "rollback_incomplete" &&
        result.files.some(({ issue }) => issue === "not_rolled_back"),
    }),
  );

/** Puts an approved draft in the project. A retry or a restart goes on where the last one stopped. */
export const deliverRound = Effect.fn("botMission.deliverRound")(function* (
  mission: BotMission,
  host: BotMissionHost["Service"],
  sealed: SealedDraft,
  approval: { readonly sessionId: string; readonly round: number; readonly attempt: number },
) {
  const run = yield* RunContext;
  const { candidate, revisionHash } = sealed;
  const { round, attempt, sessionId } = approval;
  const entry = underWay(run.runId);
  const targetPaths = candidate.targets.map(({ targetPath }) => targetPath);
  const isActive = Effect.map(run.store.run(run.runId), (row) => row?.status !== "cancelled");
  const verifyAudit = Effect.fnUntraced(function* (candidateHash: string) {
    const audits = yield* run.listStepAudits;
    const rowOf = (name: string) =>
      audits.find((row) => row.stepName === name && row.checkedRevisionHash === revisionHash);
    const check = rowOf(checkStepName(round, attempt));
    const isChecked =
      candidateHash === candidate.candidateHash &&
      check?.role === "cli" &&
      check.exitCode === 0 &&
      !check.mutatedDuringCheck;
    if (!isChecked || !mission.settings.reviewer.enabled) return isChecked;
    const critic = rowOf(criticStepName(round, attempt));
    const family = modelFamilyOf(critic?.executedFamily, null, null);
    const makers = audits.filter((row) => row.role === "maker");
    return (
      critic?.role === "critic" &&
      critic.readOnly &&
      !critic.threadInherited &&
      !critic.mutatedDuringCheck &&
      family !== null &&
      makers.some((row) => row.stepName === makerStepName(round)) &&
      makers.every((row) => row.executedFamily !== null && row.executedFamily !== family) &&
      parseStructuredCriticVerdict(critic.structuredVerdictJson)?.verdict === "pass"
    );
  });
  return yield* step(
    `deliver-r${round}`,
    { returns: BotDraftDeliveryResult },
    Effect.gen(function* () {
      yield* entry.set({ round, candidate });
      const result = yield* deliver({
        projectRoot: mission.projectRoot,
        runId: run.runId,
        round,
        candidate,
        missionBinding: bindingOf(mission),
        expectedCheckFiles: mission.checkFiles,
        // Not being able to ask is no answer: the step fails, and resuming goes on from here.
        verifyAuthorizer: (binding) =>
          Effect.orDie(
            Effect.zipWith(
              isActive,
              host.deliveryProblem(binding, sessionId, targetPaths),
              (active, problem) => active && problem === null,
            ),
          ),
        verifyAudit,
      });
      yield* entry.delete;
      return result;
    }),
  );
});

/**
 * Runs once a mission has ended. It first undoes a delivery that a cancel left half done, then
 * moves the drafts to the backup area. It deletes nothing, and leaves an unfinished log in place.
 */
export const cleanUpMission = Effect.fn("botMission.cleanUp")(function* (
  mission: BotMission,
  { id: runId, outcome }: RunEnd,
) {
  const { projectRoot } = mission;
  const isStaged = S.wrapFs(
    async () => (await S.lstatOrNull(NodePath.join(projectRoot, S.STAGING, runId))) !== null,
    "ARCHIVE_FAILED",
    runId,
  );
  if (outcome === "completed" || !(yield* isStaged)) return;
  const entry = underWay(runId);
  const pending = yield* entry.get;
  if (Option.isSome(pending)) {
    const result = yield* deliver({
      ...pending.value,
      projectRoot,
      runId,
      missionBinding: bindingOf(mission),
      expectedCheckFiles: mission.checkFiles,
      verifyAuthorizer: () => Effect.succeed(false),
      verifyAudit: () => Effect.succeed(false),
    });
    // Failing is how a cancelled run shows a reason, and asks again a few times more.
    if (result.status === "rollback_incomplete") return yield* Effect.fail(explainDelivery(result));
    yield* entry.delete;
  }
  if (yield* S.wrapFs(() => hasOpenDelivery(projectRoot, runId), "ARCHIVE_FAILED", runId)) return;
  yield* archiveStagingFolder({ projectRoot, runId, stepName: "clean-up" });
});
