// oxlint-disable effecttsgo/node-builtin-import -- WAL-journaled promotion orchestration over staged workflow outputs.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { step } from "../workflows/workflow.ts";
import { canonRel, hashFileStreaming as hf } from "./workflowReview.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import * as C from "./workflowStagingPromoteCore.ts";
import * as Ops from "./workflowStagingPromoteOps.ts";

const [j, err] = [NodePath.join, S.teamErr];

const runPromote = async (
  r: string,
  rev: WorkflowReviewCardData,
  p: [string, string, string, C.PromoteTarget[]],
) => {
  const [id, sk, ap, res] = p;
  const stageAbs = await S.walk(r, `${S.STAGING}/${id}`, "dreq");
  const walAbs = j(
    stageAbs,
    `.promote-${NodeCrypto.createHash("sha256").update(sk).digest("hex").slice(0, 12)}.json`,
  );
  const rbCtx = { r, stageAbs, walAbs, id };
  const prev = await C.readPromoteWal(walAbs, id, sk);
  if (prev?.done) {
    if (!C.eqH(prev.meta[3], ap) || !Ops.sameTargets(prev.entries, res))
      throw err("REVISION_MISMATCH", id);
    await Ops.cleanSnapsStrict(stageAbs, prev.entries);
    return prev.done;
  }
  const active = prev !== null && !prev.rolledBack;
  const same = active && C.eqH(prev.meta[3], ap) && Ops.sameTargets(prev.entries, res);
  if (active && prev.failed) {
    if (same || prev.failed[0] === "ROLLBACK_INCOMPLETE") throw err(prev.failed[0], prev.failed[1]);
    throw err("REVISION_MISMATCH", id);
  }
  const { touched, partial } = active
    ? await Ops.inspectActiveWal(r, stageAbs, prev)
    : { touched: [] as Ops.PlacedTarget[], partial: [] as string[] };
  const rec = active && (touched.length > 0 || partial.length > 0);
  if (active && !same) {
    const e = err(
      partial.length ? "ROLLBACK_INCOMPLETE" : "REVISION_MISMATCH",
      partial.length ? partial.join(",") : id,
    );
    if (rec) return await Ops.rollbackPromotion(rbCtx, prev, touched, e);
    throw e;
  }
  if (partial.length)
    return await Ops.rollbackPromotion(
      rbCtx,
      prev!,
      touched,
      err("ROLLBACK_INCOMPLETE", partial.join(",")),
    );

  const priorSnaps = prev ? Ops.snapDirs(prev.entries) : [];
  const recoveredBackups = new Set(touched.map((p) => p[2]));
  const placeFile = async (
    wal: C.PromoteWal,
    dir: string,
    t: C.PromoteTarget,
    pl: Ops.PlacedTarget[],
  ) => {
    const { s: sn, d: dst, exp } = t;
    const par = canonRel(NodePath.dirname(dst));
    if (par && par !== ".") await S.walk(r, par, "dmk");
    const [snap, dstAbs, bakRel] = [j(dir, sn), j(r, dst), `${wal.meta[4]}/${dst}`];
    const h = (t.h ??= await hf(snap));
    const [dSt, bSt] = [await Ops.lstatIn(r, dst), await Ops.lstatIn(r, bakRel)];
    if (Boolean(bSt) !== recoveredBackups.has(bakRel) || (bSt && (!C.isReg(bSt) || exp === null)))
      throw err("ROLLBACK_INCOMPLETE", dst);
    if (!bSt && !dSt && typeof exp === "string") throw err("REVISION_MISMATCH", dst);
    if (dSt) {
      if (!C.isReg(dSt)) throw err("UNSAFE_PATH", dst);
      const dh = await hf(dstAbs);
      const bh = bSt ? await hf(await S.walk(r, bakRel, "fopt")) : null;
      if (typeof exp === "string" && !C.eqH(bh ?? dh, exp))
        throw err(bSt ? "ROLLBACK_INCOMPLETE" : "REVISION_MISMATCH", dst);
      const own = rec && (await C.ownsPromotedDst(r, stageAbs, t, dSt));
      if (exp === null && !own) throw err("REVISION_MISMATCH", dst);
      if (C.eqH(dh, h)) {
        if (!own) t.noop = true;
        else t.st = 2;
        return void pl.push([t, h, bSt ? bakRel : null, own, exp]);
      }
      if (bh !== null) {
        if (!C.eqH(dh, bh)) throw err("ROLLBACK_INCOMPLETE", dst);
        // Matching bytes do not make a separately restored file ours to discard.
        const rr = Ops.recBakRel(wal.meta[4], dst);
        const recAbs = await C.mvInRoot(r, rr, dstAbs);
        if (!C.eqH(await hf(recAbs), bh)) {
          await Ops.restoreExcl(recAbs, await S.walk(r, dst, "fopt")).catch((re) => {
            throw err("ROLLBACK_INCOMPLETE", rr, re);
          });
          throw err("REVISION_MISMATCH", dst);
        }
      } else await C.mvInRoot(r, bakRel, dstAbs);
    }
    // The initial WAL and backup path cover a crash during archival. Only now can a link be ours.
    const usedBak = bSt || dSt ? bakRel : null;
    pl.push([t, h, usedBak, true, exp]);
    delete t.noop;
    const snapName = NodePath.basename(dir);
    const snapSt = await C.lstatBig(snap);
    if (!C.isReg(snapSt)) throw err("REVISION_MISMATCH", sn);
    const snapIno = C.inoKey(snapSt);
    if (!snapIno) throw err("PROMOTE_FAILED", dst);
    [t.st, t.own] = [1, [snapIno, snapName]];
    await S.writePtr(walAbs, wal);
    const onFb = (ino: string | null) => S.writePtr(walAbs, ((t.own = [ino, snapName, 1]), wal));
    const source = await S.walk(r, `${S.STAGING}/${id}/${snapName}/${sn}`, "fopt");
    const sourceStat = await C.lstatBig(source);
    if (!C.isReg(sourceStat) || C.inoKey(sourceStat) !== snapIno || !C.eqH(await hf(source), h))
      throw err("REVISION_MISMATCH", sn);
    if (usedBak) {
      const verifiedBak = await S.walk(r, bakRel, "fopt");
      if (!C.isReg(await Ops.lstatIn(r, bakRel))) throw err("ROLLBACK_INCOMPLETE", bakRel);
      if (typeof exp === "string" && !C.eqH(await hf(verifiedBak), exp)) {
        if (!bSt) await Ops.restoreExcl(verifiedBak, await S.walk(r, dst, "fopt"));
        throw err("REVISION_MISMATCH", dst);
      }
    }
    await C.linkExcl(source, await S.walk(r, dst, "fopt"), onFb);
    await S.writePtr(walAbs, ((t.st = 2), wal));
  };

  const dir = await Ops.buildPromotionSnapshot(
    r,
    stageAbs,
    rev,
    rec ? prev.entries : res,
    rec ? prev.meta[4] : null,
  ).catch((e) => {
    if (rec) return Ops.rollbackPromotion(rbCtx, prev, touched, e);
    throw e;
  });
  let [keepDir, committed, linkedCur] = [false, false, false];
  try {
    let wal: C.PromoteWal;
    try {
      const actual = await Ops.computeSnapshotDigest(rev, dir, id);
      if (!C.eqH(actual, ap)) throw err("REVISION_MISMATCH", id);
      const bakDir = same ? prev!.meta[4] : await S.freeDir(r, `${S.BACKUP}/${id}-replaced`, false);
      wal = rec ? prev! : { meta: [1, id, sk, actual, bakDir], entries: res };
      if (!rec) await S.writePtr(walAbs, wal);
    } catch (e) {
      if (rec) return await Ops.rollbackPromotion(rbCtx, prev!, touched, e);
      throw e;
    }
    const placed: Ops.PlacedTarget[] = [];
    try {
      for (const { d } of wal.entries) await S.walk(r, d, "fopt");
      for (const t of wal.entries) await placeFile(wal, dir, t, placed);
      const done: C.PromoteResult = {
        promoted: placed.map((p) => p[0].d),
        backedUp: placed.flatMap((p) => (p[2] ? [{ targetPath: p[0].d, backupPath: p[2] }] : [])),
        revisionHash: wal.meta[3],
      };
      await S.writePtr(walAbs, { ...wal, done });
      committed = true;
      linkedCur = Ops.snapDirs(wal.entries).includes(NodePath.basename(dir));
      await Ops.cleanSnapsStrict(stageAbs, wal.entries);
      if (!linkedCur) await Ops.rmDirBestEffort(dir);
      return done;
    } catch (e) {
      if (committed) throw e;
      const rest = touched.filter((x) => !placed.some((y) => y[0].d === x[0].d));
      try {
        return await Ops.rollbackPromotion(rbCtx, wal, [...rest, ...placed], e);
      } catch (rbErr) {
        keepDir = S.isTeamErr(rbErr) && rbErr.code === "ROLLBACK_INCOMPLETE";
        throw rbErr;
      }
    } finally {
      if (!keepDir && priorSnaps.length) {
        // A new intent can replace the WAL's last reference to an earlier snapshot.
        const current = new Set(Ops.snapDirs(wal.entries));
        for (const name of priorSnaps)
          if (!current.has(name)) await Ops.rmDirBestEffort(j(stageAbs, name));
      }
    }
  } finally {
    if (!keepDir && (!committed || !linkedCur)) await Ops.rmDirBestEffort(dir);
  }
};

export const promoteStagedReviewOutputs = Effect.fn("team.promoteStaged")(function* (input: {
  readonly projectRoot: string;
  readonly runId?: string;
  readonly stepName?: string;
  readonly review: WorkflowReviewCardData;
  readonly approvedRevisionHash: string;
  readonly targets?: readonly { readonly stagedPath: string; readonly targetPath: string }[];
}) {
  const id = yield* S.requireRunId(input.runId);
  const [sk, ap] = [input.stepName ?? "promote-staged", input.approvedRevisionHash.trim()];
  if (!ap) return yield* err("REVISION_MISMATCH", id);
  const res = yield* Effect.try({
    try: () => C.resolvePromoteTargets(id, input.review, input.targets),
    catch: (e) => (S.isTeamErr(e) ? e : err("UNSAFE_PATH", id, e)),
  });
  const eff = S.withLockedRoot(
    () => S.safeRoot(input.projectRoot, input.review.projectRoot),
    "PROMOTE_FAILED",
    id,
    (r) =>
      Effect.uninterruptible(
        S.wrapFs(() => runPromote(r, input.review, [id, sk, ap, res]), "PROMOTE_FAILED", id),
      ),
  ).pipe(
    Effect.map((value): Schema.Json => ({ ok: true, value })),
    Effect.catchTags({
      WorkflowTeamError: (e) =>
        C.TERMINAL_PROMOTE_CODES.has(e.code)
          ? Effect.succeed<Schema.Json>({ ok: false, code: e.code, subject: e.subject })
          : Effect.fail(e),
    }),
  );
  type Box = { ok: true; value: C.PromoteResult } | { ok: false; code: string; subject: string };
  const box = (yield* step(sk, { returns: Schema.Json, retry: { times: 0 } }, eff)) as Box;
  return box.ok ? box.value : yield* err(box.code, box.subject);
});
