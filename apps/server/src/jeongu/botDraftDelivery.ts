// oxlint-disable effecttsgo/node-builtin-import -- links, file identity and exclusive placement need the real file system.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  isSameOrInsideProjectPath as isInside,
  normalizeProjectPathForComparison as normCmp,
} from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Log from "./botDraftDeliveryLog.ts";
import { canonRel, hashFileStreaming } from "./workflowReview.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import * as C from "./workflowStagingPromoteCore.ts";

const fs = NodeFS.promises;
// The delivery log sits in the run's folder, so drafts must be a level below, where a Maker can't reach it.
const ROUND_DIR = /^\.jeongu\/bot-staging\/[A-Za-z0-9._-]+\/./;
const WINDOWS_UNUSABLE_NAME = /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** What the check, the Critic and the owner all judge. Every path is project-relative. */
export const BotDraftCandidate = Schema.Struct({
  stagingDir: Schema.String,
  targets: Schema.Array(
    Schema.Struct({
      stagedPath: Schema.String,
      targetPath: Schema.String,
      stagedSha256: Schema.String,
      /** Null when nothing was there. */
      priorTargetSha256: Schema.NullOr(Schema.String),
    }),
  ),
  candidateHash: Schema.String,
});
export type BotDraftCandidate = typeof BotDraftCandidate.Type;

const hashCandidate = ({ stagingDir, targets }: Omit<BotDraftCandidate, "candidateHash">) => {
  const row = (t: BotDraftCandidate["targets"][number]) =>
    [t.stagedPath, t.targetPath, t.stagedSha256, t.priorTargetSha256] as const;
  const bound = JSON.stringify(["bot-draft-candidate-v1", stagingDir, targets.map(row)]);
  return NodeCrypto.createHash("sha256").update(bound).digest("hex");
};

/** False when a Windows short name (`GIT~1`) stands in for the real folder. */
const isSpelledAsOnDisk = async (root: string, rel: string) => {
  let existing = NodePath.join(root, rel);
  while ((await S.lstatOrNull(existing)) === null) existing = NodePath.dirname(existing);
  return normCmp(await fs.realpath(existing)) === normCmp(existing);
};

export interface SealBotDraftInput {
  readonly projectRoot: string;
  /** The round's own folder, below `.jeongu/bot-staging/<runId>/`. */
  readonly stagingDir: string;
  /** `path` is relative to `stagingDir`. Every other path here is relative to the project. */
  readonly items: ReadonlyArray<{ readonly path: string; readonly targetPath: string }>;
  readonly allowedWriteRoots: ReadonlyArray<string>;
  readonly checkFiles: ReadonlyArray<{ readonly path: string }>;
  readonly nestedProjectRoots: ReadonlyArray<string>;
}

const seal = async (input: SealBotDraftInput): Promise<BotDraftCandidate> => {
  const root = await S.safeRoot(input.projectRoot);
  const abs = (rel: string) => NodePath.resolve(root, rel);
  const stagingDir = canonRel(NodePath.relative(root, abs(input.stagingDir)));
  if (!ROUND_DIR.test(stagingDir)) throw S.teamErr("UNSAFE_PATH", input.stagingDir);
  if (input.items.length === 0) throw S.teamErr("NO_TARGETS", stagingDir);

  const writeRoots = input.allowedWriteRoots.flatMap((raw) => C.safeRel(raw) ?? []);
  const checkFiles = new Set(input.checkFiles.map((file) => canonRel(file.path).toLowerCase()));
  const nested = (
    await Promise.all(input.nestedProjectRoots.map((p) => fs.realpath(abs(p)).catch(() => abs(p))))
  ).filter((path) => isInside(root, path) && normCmp(path) !== normCmp(root));
  const mayWrite = (target: string) => {
    const names = target.toLowerCase().split("/");
    return (
      names[0] !== "team" &&
      !names.some((n) => n === ".git" || n === ".jeongu" || WINDOWS_UNUSABLE_NAME.test(n)) &&
      !checkFiles.has(names.join("/")) &&
      !nested.some((path) => isInside(path, abs(target))) &&
      writeRoots.some(
        (dir) => normCmp(abs(dir)) !== normCmp(abs(target)) && isInside(abs(dir), abs(target)),
      )
    );
  };

  const targets: Array<BotDraftCandidate["targets"][number]> = [];
  const taken: Array<string> = [];
  for (const item of input.items) {
    const [draftPath, targetPath] = [C.safeRel(item.path), C.safeRel(item.targetPath)];
    if (!draftPath) throw S.teamErr("UNSAFE_PATH", item.path);
    if (!targetPath || !mayWrite(targetPath)) throw S.teamErr("UNSAFE_PATH", item.targetPath);
    const key = targetPath.toLowerCase();
    if (taken.some((t) => t === key || t.startsWith(`${key}/`) || key.startsWith(`${t}/`)))
      throw S.teamErr("DUPLICATE_TARGET", targetPath);
    taken.push(key);
    const stagedPath = `${stagingDir}/${draftPath}`;
    const stagedSha256 = await Log.plainFileSha(root, stagedPath);
    if (stagedSha256 === null) throw S.teamErr("MISSING_FILE", stagedPath);
    const priorTargetSha256 = await Log.plainFileSha(root, targetPath);
    for (const rel of [stagedPath, targetPath])
      if (!(await isSpelledAsOnDisk(root, rel))) throw S.teamErr("UNSAFE_PATH", rel);
    targets.push({ stagedPath, targetPath, stagedSha256, priorTargetSha256 });
  }
  targets.sort((a, b) => (a.targetPath < b.targetPath ? -1 : 1));
  return { stagingDir, targets, candidateHash: hashCandidate({ stagingDir, targets }) };
};

/** Fixes a round's exact drafts, destinations and what those destinations hold now. Writes nothing. */
export const sealBotDraftCandidate = Effect.fn("botDraftDelivery.seal")(function* (
  input: SealBotDraftInput,
) {
  return yield* S.wrapFs(() => seal(input), "SEAL_FAILED", input.stagingDir);
});

export interface BotMissionBinding {
  readonly environmentId: string;
  readonly projectId: string;
  readonly canonicalProjectRoot: string;
}

export interface ApplyBotDraftInput {
  readonly projectRoot: string;
  readonly runId: string;
  readonly round: number;
  readonly candidate: BotDraftCandidate;
  readonly missionBinding: BotMissionBinding;
  /** As they were when the mission started. */
  readonly expectedCheckFiles: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
  /**
   * Whether the mission is active, still bound to this environment, project and folder, and its
   * human approver still has owner-level permission. `false` undoes the delivery; a defect leaves
   * it for the next call to finish, so use one when the answer can't be read.
   */
  readonly verifyAuthorizer: (binding: BotMissionBinding) => Effect.Effect<boolean>;
  /** Whether the server's own records hold every required pass for this exact candidate. */
  readonly verifyAudit: (candidateHash: string) => Effect.Effect<boolean>;
}

const freshLog = ({ runId, round, candidate }: ApplyBotDraftInput): Log.DeliveryLog => ({
  version: 1,
  runId,
  round,
  candidateHash: candidate.candidateHash,
  targets: candidate.targets.map(({ targetPath, stagedSha256, priorTargetSha256: prior }) => ({
    targetPath,
    stagedSha256,
    expectedPriorSha256: prior,
    backupRelPath: prior && `${S.BACKUP}/${runId}-replaced/r${round}/${targetPath}`,
    state: "pending",
    own: null,
  })),
  rollback: null,
  result: null,
});

const allMatch = async (root: string, files: ReadonlyArray<readonly [string, string]>) => {
  for (const [path, sha256] of files) {
    const rel = C.safeRel(path);
    if (rel === null || (await Log.shaOrUnsafe(root, rel)) !== sha256) return false;
  }
  return true;
};

/**
 * Moves a live file into the backup area. If it isn't the exact file expected there, someone
 * changed it since it was inspected, so it goes straight back.
 */
const moveAside = async (root: string, from: string, to: string, sha256: string, own?: string) => {
  const live = await S.walk(root, from, "fopt");
  const moved = await C.mvInRoot(root, to, live);
  const ino = C.inoKey(await C.lstatBig(moved));
  if ((own === undefined || ino === own) && (await Log.plainFileSha(root, to)) === sha256) return;
  await fs.link(moved, live);
  await fs.unlink(moved);
  throw S.teamErr("TARGET_CHANGED", from);
};

/**
 * Puts a verified copy of `from` at the target, which must be empty. The copy waits in staging:
 * linking `from` itself would let a later edit there change the owner's file.
 */
const putCopy = async (
  { root, runDir, snapName, log }: Log.Delivery,
  index: number,
  { from, sha256, name }: { readonly from: string; readonly sha256: string; readonly name: string },
  beforeLink: (own: Log.LogTarget["own"]) => Promise<unknown>,
) => {
  const { targetPath } = log.targets[index]!;
  const copy = NodePath.join(await S.walk(root, `${runDir}/${snapName}`, "dmk"), name);
  await fs.rm(copy, { force: true });
  await fs.copyFile(await S.walk(root, from, "fopt"), copy);
  const ino = C.inoKey(await C.lstatBig(copy));
  if (ino === null || (await hashFileStreaming(copy)) !== sha256)
    throw S.teamErr("REVISION_MISMATCH", from);
  const parent = canonRel(NodePath.dirname(targetPath));
  if (parent !== ".") await S.walk(root, parent, "dmk");
  await beforeLink({ ino, copied: false });
  await C.linkExcl(copy, await S.walk(root, targetPath, "fopt"), async (fallback) => {
    await beforeLink(fallback === null ? null : { ino: fallback, copied: true });
  });
};

/** Takes one target one state further. */
const advance = async (delivery: Log.Delivery, index: number, candidate: BotDraftCandidate) => {
  await delivery.save({});
  const { state, targetPath, backupRelPath, expectedPriorSha256 } = delivery.log.targets[index]!;
  if (state === "pending" && backupRelPath !== null && expectedPriorSha256 !== null) {
    await moveAside(delivery.root, targetPath, backupRelPath, expectedPriorSha256);
    return delivery.mark(index, { state: "backed_up" });
  }
  const { stagedPath: from, stagedSha256: sha256 } = candidate.targets[index]!;
  const claim = (own: Log.LogTarget["own"]) => delivery.mark(index, { own });
  await putCopy(delivery, index, { from, sha256, name: String(index) }, claim).catch(async (e) => {
    await claim(null);
    throw e;
  });
  return delivery.mark(index, { state: "placed" });
};

const undo = async (delivery: Log.Delivery, index: number) => {
  let target: Log.LogTarget = delivery.log.targets[index]!;
  const { targetPath, backupRelPath, expectedPriorSha256: prior, stagedSha256 } = target;
  if (target.state === "placed") {
    const archive = delivery.rolledBackPath(target);
    await moveAside(delivery.root, targetPath, archive, stagedSha256, target.own?.ino);
    const state = prior === null ? "pending" : "backed_up";
    target = await delivery.mark(index, { state, own: null });
  }
  if (target.state === "backed_up" && backupRelPath !== null && prior !== null) {
    const original = { from: backupRelPath, sha256: prior, name: `${index}-original` };
    await putCopy(delivery, index, original, () => Promise.resolve());
    await delivery.mark(index, { state: "pending" });
  }
};

/** Puts back every target that is still exactly as JeonGu left it, and names the rest. */
const rollBack = async (
  delivery: Log.Delivery,
  seen: Array<Log.SeenTarget>,
  reason: Log.StopReason,
) => {
  const files: Array<Log.ProblemFile> = [...(delivery.log.rollback?.files ?? [])];
  const known = new Set(files.map((f) => f.targetPath));
  files.push(...seen.flatMap((s) => s.files).filter((f) => !known.has(f.targetPath)));
  await delivery.save({ rollback: { reason, files: [...files] } });
  const causes: Array<unknown> = [];
  for (const [index, target] of [...delivery.log.targets.entries()].toReversed()) {
    const { targetPath, backupRelPath: backupPath } = target;
    if (files.some((f) => f.targetPath === targetPath)) continue;
    try {
      await undo(delivery, index);
    } catch (cause) {
      causes.push(cause);
      files.push({ targetPath, issue: "not_rolled_back", backupPath });
    }
  }
  const clean = files.every((f) => f.issue === "changed_before_delivery");
  const status = clean ? "rolled_back" : "rollback_incomplete";
  return { result: { status, reason, files } satisfies Log.BotDraftDeliveryResult, causes };
};

const deliver = Effect.fnUntraced(function* (root: string, input: ApplyBotDraftInput) {
  const { candidate, missionBinding: binding, runId } = input;
  const io = <A>(run: () => Promise<A>) => S.wrapFs(run, "DELIVERY_FAILED", runId);
  const refused = (
    reason: Log.StopReason,
    files: Array<Log.ProblemFile>,
  ): Log.BotDraftDeliveryResult => ({
    status: "refused",
    reason,
    files,
  });

  const delivery = yield* io(() => Log.Delivery.open(root, freshLog(input)));
  if (
    delivery === null ||
    hashCandidate(candidate) !== candidate.candidateHash ||
    !candidate.stagingDir.startsWith(`${S.STAGING}/${runId}/`)
  )
    return refused("candidate_mismatch", []);

  /** The copies share the delivered files' identity, so none may stay behind in staging. */
  const finish = (result: Log.BotDraftDeliveryResult) =>
    io(async () => {
      if (delivery.log.result === null) await delivery.save({ result });
      const copies = NodePath.join(root, delivery.runDir, delivery.snapName);
      await fs.rm(copies, { recursive: true, force: true });
      return result;
    });
  if (delivery.log.result !== null) return yield* finish(delivery.log.result);

  const brokenCondition = Effect.gen(function* () {
    if (normCmp(binding.canonicalProjectRoot) !== normCmp(root)) return "not_authorized";
    if (!(yield* input.verifyAuthorizer(binding))) return "not_authorized";
    const checks = input.expectedCheckFiles.map((f) => [f.path, f.sha256] as const);
    if (!(yield* io(() => allMatch(root, checks)))) return "check_files_changed";
    if (!(yield* input.verifyAudit(candidate.candidateHash))) return "audit_missing";
    const drafts = candidate.targets.map((t) => [t.stagedPath, t.stagedSha256] as const);
    return (yield* io(() => allMatch(root, drafts))) ? null : "draft_changed";
  });

  let writeFailed = false;
  for (;;) {
    // Once a rollback has begun it is finished, never turned back into a delivery.
    const broken: Log.StopReason | null = delivery.log.rollback?.reason ?? (yield* brokenCondition);
    const seen = yield* io(() => delivery.inspect());
    const files = seen.flatMap((s) => s.files);
    const reason =
      broken ?? (files.length > 0 ? "targets_changed" : writeFailed ? "write_failed" : null);
    if (reason !== null) {
      if (delivery.log.rollback === null && seen.every((s) => s.state === "pending"))
        return refused(reason, files);
      const { result, causes } = yield* io(() => rollBack(delivery, seen, reason));
      if (causes.length === 0) return yield* finish(result);
      // A busy file is no conflict, so this verdict isn't kept: the next call finishes the rollback.
      yield* Effect.logWarning("Bot draft rollback stopped short", causes);
      return result;
    }
    const next = seen.findIndex((s) => s.state !== "placed");
    if (next === -1)
      return yield* finish({
        status: "applied",
        candidateHash: candidate.candidateHash,
        files: delivery.log.targets.map(({ targetPath, backupRelPath: backupPath }) => ({
          targetPath,
          backupPath,
        })),
      });
    writeFailed = yield* io(() => advance(delivery, next, candidate)).pipe(
      Effect.as(false),
      Effect.catch((error) =>
        Effect.logWarning("Bot draft delivery step failed", error).pipe(Effect.as(true)),
      ),
    );
  }
});

/**
 * Delivers an approved candidate, or continues one that a restart interrupted. Every condition is
 * checked again before each file moves. Call it with the same input until it returns.
 */
export const applyVerifiedBotDraft = Effect.fn("botDraftDelivery.apply")(function* (
  input: ApplyBotDraftInput,
) {
  const { runId, round } = input;
  if (!S.SAFE_RUN.test(runId) || !Number.isSafeInteger(round) || round < 1)
    return yield* S.teamErr("INVALID_RUN_ID", `${runId} r${round}`);
  return yield* S.withLockedRoot(
    () => S.safeRoot(input.projectRoot),
    "DELIVERY_FAILED",
    runId,
    (root) => Effect.uninterruptible(deliver(root, input)),
  );
});
