// oxlint-disable effecttsgo/node-builtin-import -- the log is compared with real files, links and file identity.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import { hashFileStreaming } from "./workflowReview.ts";
import { getFsErrorCode } from "./workflowRoomLog.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import * as C from "./workflowStagingPromoteCore.ts";
import * as Ops from "./workflowStagingPromoteOps.ts";

const NullableString = Schema.NullOr(Schema.String);

const StopReason = Schema.Literals([
  "candidate_mismatch",
  "not_authorized",
  "check_files_changed",
  "audit_missing",
  "draft_changed",
  "targets_changed",
  "write_failed",
]);
export type StopReason = typeof StopReason.Type;

const ProblemFile = Schema.Struct({
  targetPath: Schema.String,
  issue: Schema.Literals([
    "changed_before_delivery",
    /** Edited, removed or recreated once JeonGu had backed it up or placed its draft. */
    "changed_after_delivery_began",
    "backup_missing_or_damaged",
    "not_rolled_back",
  ]),
  /** Where the original is, or should be. Null when JeonGu never moved one. */
  backupPath: NullableString,
  /** A file JeonGu was moving out of the target when it was interrupted. */
  heldPath: Schema.optionalKey(Schema.String),
});
export type ProblemFile = typeof ProblemFile.Type;

export const BotDraftDeliveryResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("applied"),
    candidateHash: Schema.String,
    files: Schema.Array(Schema.Struct({ targetPath: Schema.String, backupPath: NullableString })),
  }),
  Schema.Struct({
    /** Final for the round, except `refused` and a rollback with `not_rolled_back` files. */
    status: Schema.Literals(["refused", "rolled_back", "rollback_incomplete"]),
    reason: StopReason,
    files: Schema.Array(ProblemFile),
  }),
]);
export type BotDraftDeliveryResult = typeof BotDraftDeliveryResult.Type;

const LogTarget = Schema.Struct({
  targetPath: Schema.String,
  stagedSha256: Schema.String,
  expectedPriorSha256: NullableString,
  backupRelPath: NullableString,
  state: Schema.Literals(["pending", "backed_up", "placed"]),
  /** The file JeonGu put, or was about to put, at the target. Same bytes in another file aren't ours. */
  own: Schema.NullOr(Schema.Struct({ ino: Schema.String, copied: Schema.Boolean })),
});
export type LogTarget = typeof LogTarget.Type;

const DeliveryLog = Schema.Struct({
  version: Schema.Literal(1),
  runId: Schema.String,
  round: Schema.Number,
  candidateHash: Schema.String,
  targets: Schema.Array(LogTarget),
  rollback: Schema.NullOr(Schema.Struct({ reason: StopReason, files: Schema.Array(ProblemFile) })),
  result: Schema.NullOr(BotDraftDeliveryResult),
});
export type DeliveryLog = typeof DeliveryLog.Type;
const decodeLog = Schema.decodeUnknownSync(Schema.fromJsonString(DeliveryLog));

/** Null when nothing is at `rel`. A link, a folder, or a path through a link is UNSAFE_PATH. */
export const plainFileSha = async (root: string, rel: string) => {
  const stat = await Ops.lstatIn(root, rel);
  if (stat === null) return null;
  if (!C.isReg(stat)) throw S.teamErr("UNSAFE_PATH", rel);
  return hashFileStreaming(NodePath.join(root, rel));
};
export const shaOrUnsafe = (root: string, rel: string) =>
  plainFileSha(root, rel).catch((e) => (S.isTeamErr(e) ? "unsafe" : Promise.reject(e)));

export interface SeenTarget {
  readonly state: LogTarget["state"];
  readonly files: ReadonlyArray<ProblemFile>;
}

/** Whether a run has a delivery that began and has no final result, or a log that can't be read. */
export const hasOpenDelivery = async (root: string, runId: string) => {
  const folder = NodePath.join(root, S.STAGING, runId);
  for (const name of await NodeFS.promises.readdir(folder)) {
    if (!/^\.apply-r\d+\.json$/.test(name)) continue;
    try {
      const text = await NodeFS.promises.readFile(NodePath.join(folder, name), "utf8");
      if (decodeLog(text).result === null) return true;
    } catch {
      return true;
    }
  }
  return false;
};

/** One round's delivery. Every change to `log` is on disk before the next file moves. */
export class Delivery {
  readonly root: string;
  readonly runDir: string;
  readonly snapName: string;
  readonly logRel: string;
  log: DeliveryLog;

  private constructor(root: string, log: DeliveryLog) {
    this.root = root;
    this.runDir = `${S.STAGING}/${log.runId}`;
    this.snapName = `.snap-r${log.round}`;
    this.logRel = `${this.runDir}/.apply-r${log.round}.json`;
    this.log = log;
  }

  /** Resumes the round's log, or starts `fresh`. Null when the log is for another candidate. */
  static async open(root: string, fresh: DeliveryLog) {
    const delivery = new Delivery(root, fresh);
    const stat = await Ops.lstatIn(root, delivery.logRel);
    if (stat === null) return delivery;
    if (!C.isReg(stat)) throw S.teamErr("UNSAFE_PATH", delivery.logRel);
    try {
      delivery.log = decodeLog(
        await NodeFS.promises.readFile(NodePath.join(root, delivery.logRel), "utf8"),
      );
    } catch (cause) {
      throw S.teamErr("DELIVERY_LOG_INVALID", delivery.logRel, cause);
    }
    return delivery.log.candidateHash === fresh.candidateHash ? delivery : null;
  }

  async save(patch: Partial<DeliveryLog>) {
    const next = { ...this.log, ...patch };
    await S.writePtr(NodePath.join(this.root, this.logRel), next);
    this.log = next;
  }

  async mark(index: number, patch: Partial<LogTarget>) {
    const targets = this.log.targets.map((t, i) => (i === index ? { ...t, ...patch } : t));
    await this.save({ targets });
    return this.log.targets[index]!;
  }

  rolledBackPath(target: LogTarget) {
    return `${S.BACKUP}/${this.log.runId}-rolled-back/r${this.log.round}/${target.targetPath}`;
  }

  /** What each target really is now, including a step that a crash left done but unrecorded. */
  async inspect() {
    const seen: Array<SeenTarget> = [];
    for (const [index, target] of this.log.targets.entries()) {
      const found = await this.inspectTarget(target, index);
      if (found.state !== target.state) await this.mark(index, { state: found.state });
      seen.push(found);
    }
    return seen;
  }

  private async inspectTarget(target: LogTarget, index: number): Promise<SeenTarget> {
    const { root } = this;
    const { targetPath, backupRelPath, stagedSha256, expectedPriorSha256: prior } = target;
    const undoing = this.log.rollback !== null;
    const problem = (issue: ProblemFile["issue"], backupPath = backupRelPath): ProblemFile => ({
      targetPath,
      issue,
      backupPath,
    });
    const rolledBack = undoing ? this.rolledBackPath(target) : null;
    const heldBackup = backupRelPath && (await this.finishMove(backupRelPath, targetPath));
    // The original has left its place, so delivery has begun even if the log still says pending.
    if (heldBackup)
      return { state: "backed_up", files: [problem("changed_after_delivery_began", heldBackup)] };
    const heldPath = rolledBack && (await this.finishMove(rolledBack, targetPath));
    const live = await shaOrUnsafe(root, targetPath);
    const backup = backupRelPath === null ? null : await shaOrUnsafe(root, backupRelPath);
    const backupOk = prior === null || backup === prior;
    if (heldPath) {
      const files = [{ ...problem("changed_after_delivery_began"), heldPath }];
      if (!backupOk) files.push({ ...problem("backup_missing_or_damaged"), heldPath });
      return { state: target.state, files };
    }

    let state = target.state;
    if (!undoing && target.own !== null && live !== null) state = "placed";
    else if (!undoing && state === "pending" && backup !== null) state = "backed_up";
    if (
      rolledBack !== null &&
      state === "placed" &&
      live !== stagedSha256 &&
      (await shaOrUnsafe(root, rolledBack)) === stagedSha256
    )
      state = prior === null ? "pending" : "backed_up";
    if (undoing && state === "backed_up" && live === prior && backupOk) state = "pending";

    const files: Array<ProblemFile> = [];
    if (state === "pending") {
      if (live !== prior) files.push(problem("changed_before_delivery", null));
      return { state, files };
    }
    const untouched =
      state === "backed_up" ? live === null : live === stagedSha256 && (await this.owns(index));
    if (!untouched) files.push(problem("changed_after_delivery_began"));
    if (!backupOk) files.push(problem("backup_missing_or_damaged"));
    return { state, files };
  }

  private owns(index: number) {
    const { targetPath: d, stagedSha256: h, own } = this.log.targets[index]!;
    const placed: C.PromoteTarget = { s: String(index), d, h, st: 2 };
    if (own) placed.own = own.copied ? [own.ino, this.snapName, 1] : [own.ino, this.snapName];
    return C.ownsPromotedDst(this.root, NodePath.join(this.root, this.runDir), placed);
  }

  /** Completes a move that a crash cut short. Returns the held file's path if the owner is in the way. */
  private async finishMove(rel: string, targetPath: string) {
    const [hold, livePath] = [C.backupHoldRel(rel), NodePath.join(this.root, targetPath)];
    const held = await Ops.lstatIn(this.root, hold);
    if (held === null) return null;
    const file = C.inoKey(held);
    const isMoved = file === C.inoKey(await Ops.lstatIn(this.root, rel));
    if (!isMoved && (await shaOrUnsafe(this.root, targetPath)) !== null) {
      if (file === null || file !== C.inoKey(await C.lstatBig(livePath))) return hold;
      // The move was given up and the live file put back. Only its second name is left over.
      await NodeFS.promises.unlink(NodePath.join(this.root, hold));
      return null;
    }
    try {
      await C.mvInRoot(this.root, rel, livePath);
      return null;
    } catch (e) {
      // A team error with another cause is a disk failure, which the next call can retry.
      const cause = S.isTeamErr(e) ? e.cause : e;
      if (cause === undefined || getFsErrorCode(cause) === "EEXIST") return hold;
      throw e;
    }
  }
}
