// oxlint-disable effecttsgo/node-builtin-import -- snapshot staging, active-WAL inspection, strict snapshot cleanup, and atomic rollback helpers for promoteStagedReviewOutputs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normCmp } from "@t3tools/shared/path";
import { canonRel, computeDigestAsync, hashFileStreaming as hf } from "./workflowReview.ts";
import { getFsErrorCode as fsCode } from "./workflowRoomLog.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import * as C from "./workflowStagingPromoteCore.ts";

const [fs, j, err] = [NodeFS.promises, NodePath.join, S.teamErr];
const copyExcl = (s: string, d: string) => fs.copyFile(s, d, NodeFS.constants.COPYFILE_EXCL);
const RO_NF = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);

export type PlacedTarget = [
  C.PromoteTarget,
  string,
  string | null,
  boolean,
  string | null | undefined,
];

export const restoreExcl = async (s: string, d: string, expected?: string) => {
  const tmp = j(NodePath.dirname(d), `.jeongu-rst-${NodeCrypto.randomUUID()}`);
  let srcFh: NodeFS.promises.FileHandle | null = null;
  let dstFh: NodeFS.promises.FileHandle | null = null;
  let created = false;
  try {
    srcFh = await fs.open(s, RO_NF);
    if (!(await srcFh.stat()).isFile()) throw err("UNSAFE_PATH", NodePath.basename(s));
    dstFh = await fs.open(tmp, "wx");
    created = true;
    const buf = Buffer.allocUnsafe(65_536);
    const hash = NodeCrypto.createHash("sha256");
    for (;;) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      for (let off = 0; off < bytesRead;) {
        const { bytesWritten } = await dstFh.write(buf, off, bytesRead - off, null);
        if (bytesWritten <= 0) throw err("PROMOTE_FAILED", NodePath.basename(d));
        off += bytesWritten;
      }
    }
    await dstFh.close();
    dstFh = null;
    if (expected !== undefined && !C.eqH(hash.digest("hex"), expected))
      throw err("ROLLBACK_INCOMPLETE", NodePath.basename(d));
    await fs.link(tmp, d);
  } finally {
    await srcFh?.close().catch(() => 0);
    await dstFh?.close().catch(() => 0);
    if (created) await fs.unlink(tmp).catch(() => 0);
  }
};

const targetKey = (es: readonly C.PromoteTarget[]) =>
  es
    .map((e) => `${e.s}\0${e.d}`)
    .toSorted()
    .join("\n");

export const sameTargets = (a: readonly C.PromoteTarget[], b: readonly C.PromoteTarget[]) =>
  a.length === b.length && targetKey(a) === targetKey(b);

export const recBakRel = (bakDir: string, d: string) =>
  `${S.BACKUP}/${NodePath.basename(bakDir)}-reconcile/${d}`;

export const lstatIn = async (r: string, rel: string) => {
  let [c, st]: [string, C.AnyStat | null] = [r, null];
  for (const [i, seg] of rel.split("/").filter(Boolean).entries()) {
    if (i > 0) {
      if (!st) return null;
      if (st.isSymbolicLink() || !st.isDirectory()) throw err("UNSAFE_PATH", rel);
    }
    st = await C.lstatBig((c = j(c, seg)));
  }
  return st;
};

export const snapDirs = (es: readonly C.PromoteTarget[]) => [
  ...new Set(es.flatMap((e) => (e.own?.[1] ? [e.own[1]] : []))),
];

export const rmDirBestEffort = (d: string) =>
  fs.rm(d, { recursive: true, force: true }).catch(() => undefined);

export const cleanSnapsBestEffort = (stageAbs: string, es: readonly C.PromoteTarget[]) =>
  Promise.all(snapDirs(es).map((s) => rmDirBestEffort(j(stageAbs, s))));

export const cleanSnapsStrict = async (stageAbs: string, es: readonly C.PromoteTarget[]) => {
  for (const s of snapDirs(es)) {
    const sp = j(stageAbs, s);
    await fs.rm(sp, { recursive: true, force: true });
    if (await C.lstatBig(sp)) throw err("PROMOTE_FAILED", s);
  }
};

const originalIntact = async (r: string, t: C.PromoteTarget, expected = t.exp) => {
  if (typeof expected !== "string" && (t.noop || (!t.st && !t.own))) return true;
  const before = await lstatIn(r, t.d);
  if (typeof expected !== "string") return !before;
  if (!C.isReg(before)) return false;
  const fh = await fs.open(await S.walk(r, t.d, "fopt"), RO_NF);
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || !st.ino || C.inoKey(st) !== C.inoKey(before)) return false;
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false })) hash.update(chunk);
    const end = await lstatIn(r, t.d);
    return (
      !!end &&
      "ctimeNs" in end &&
      C.inoKey(end) === C.inoKey(st) &&
      end.ctimeNs === st.ctimeNs &&
      end.mtimeNs === st.mtimeNs &&
      end.size === st.size &&
      C.eqH(hash.digest("hex"), expected)
    );
  } finally {
    await fh.close();
  }
};

/** `readOnly` reports a half-made backup where it is, for a caller that has proven nothing yet. */
export const inspectActiveWal = async (
  r: string,
  stageAbs: string,
  prev: C.PromoteWal,
  { readOnly = false }: { readonly readOnly?: boolean } = {},
) => {
  const touched: PlacedTarget[] = [];
  const partial = new Set<string>();
  // Only null means absent. An unsafe path must never be used as an empty restore slot.
  const safeStat = async (rel: string) => {
    try {
      const st = await lstatIn(r, rel);
      if (!st || C.isReg(st)) return st;
    } catch (e) {
      if (C.canRetry(e)) throw e;
    }
    partial.add(rel);
    return undefined;
  };
  const owns = (t: C.PromoteTarget, st: C.AnyStat) =>
    C.ownsPromotedDst(r, stageAbs, t, st).catch((e) => {
      if (C.canRetry(e)) throw e;
      partial.add(t.d);
      return false;
    });
  const finishHold = async (rel: string, dst: string) => {
    const hold = C.backupHoldRel(rel);
    if (!(await safeStat(hold))) return;
    if (readOnly) return void partial.add(hold);
    if ((await safeStat(dst)) === undefined) return void partial.add(hold);
    try {
      await C.mvInRoot(r, rel, j(r, dst));
    } catch (e) {
      if (fsCode(e) === "EEXIST") return void partial.add(rel);
      if (S.isTeamErr(e) && (e.code === "ROLLBACK_INCOMPLETE" || e.code === "UNSAFE_PATH"))
        return void partial.add(e.subject);
      throw e;
    }
  };
  for (const t of prev.entries) {
    const [bRel, rr] = [`${prev.meta[4]}/${t.d}`, recBakRel(prev.meta[4], t.d)];
    await finishHold(bRel, t.d);
    await finishHold(rr, t.d);
    const [bSt, rSt, dSt] = await Promise.all([safeStat(bRel), safeStat(rr), safeStat(t.d)]);
    if (rSt) {
      if (bSt && !readOnly) {
        const [rrAbs, bAbs] = await Promise.all([S.walk(r, rr, "fopt"), S.walk(r, bRel, "fopt")]);
        const bh = await hf(bAbs);
        if (!C.eqH(await hf(rrAbs), bh)) partial.add(rr);
        else {
          const archive = await S.freeDir(r, `${prev.meta[4]}-recovered`);
          const saved = `${archive}/${t.d}`;
          if (!C.eqH(await hf(await C.mvInRoot(r, saved, rrAbs)), bh)) partial.add(saved);
        }
      } else partial.add(rr);
    }
    if (bSt || (dSt && (await owns(t, dSt)))) {
      touched.push([t, t.h ?? "", bSt === null ? null : bRel, true, t.exp]);
    } else if (t.st === 1 && !t.own && t.exp === undefined && dSt) {
      // An intent alone can resume promotion but cannot authorize moving the destination back.
      touched.push([t, t.h ?? "", null, false, t.exp]);
    } else if (
      dSt !== undefined &&
      !(await originalIntact(r, t).catch((e) => (C.canRetry(e) ? Promise.reject(e) : false)))
    ) {
      partial.add(t.d);
    }
  }
  return { touched, partial: [...partial] };
};

export const buildPromotionSnapshot = async (
  r: string,
  stageAbs: string,
  rev: WorkflowReviewCardData,
  entries: readonly C.PromoteTarget[],
  recBak: string | null,
) => {
  const tmp = await fs.mkdtemp(j(stageAbs, ".snap-"));
  try {
    const byDst = new Map(entries.map((t) => [normCmp(j(r, t.d)), t]));
    const [seen, snaps] = [new Set<string>(), new Map<string, string | null>()];
    const all = [...rev.items, ...(rev.pinnedInputs ?? [])].flatMap((x) => C.safeRel(x.path) ?? []);
    for (const rel of new Set(all)) {
      const k = normCmp(j(r, rel));
      const ent = byDst.get(k);
      let src = await S.walk(r, rel, "fopt");
      let st = await C.lstatBig(src);
      if (recBak && ent) {
        const bRel = `${recBak}/${ent.d}`;
        const bSt = await lstatIn(r, bRel);
        if (bSt) [src, st] = [await S.walk(r, bRel, "fopt"), bSt];
        else if (ent.exp === null && (await C.ownsPromotedDst(r, stageAbs, ent, st))) st = null;
      }
      if (!st) snaps.set(k, snaps.get(k) ?? null);
      else if (!C.isReg(st)) throw err("UNSAFE_PATH", rel);
      else {
        const dest = j(tmp, rel);
        await fs.mkdir(NodePath.dirname(dest), { recursive: true });
        try {
          await copyExcl(src, dest);
          snaps.set(k, dest);
        } catch (e) {
          if (fsCode(e) !== "EEXIST" || !seen.has(rel.toLowerCase())) throw e;
        }
        seen.add(rel.toLowerCase());
      }
    }
    for (const t of entries) {
      const sp = j(tmp, t.s);
      if (!(await S.lstatOrNull(sp))?.isFile()) throw err("MISSING_FILE", t.s);
      const sh = await hf(sp);
      if (recBak && t.h && !C.eqH(sh, t.h)) throw err("REVISION_MISMATCH", t.s);
      if (!recBak) {
        t.h = sh;
        const sp2 = snaps.get(normCmp(j(r, t.d)));
        if (sp2 !== undefined) t.exp = sp2 ? await hf(sp2) : null;
      }
    }
    return tmp;
  } catch (e) {
    await rmDirBestEffort(tmp);
    throw e;
  }
};

export const computeSnapshotDigest = (rev: WorkflowReviewCardData, dir: string, id: string) =>
  computeDigestAsync({ ...rev, projectRoot: dir }).catch((e) => {
    throw err("HASH_FAILED", id, e);
  });

export const rollbackPromotion = async (
  ctx: {
    readonly r: string;
    readonly stageAbs: string;
    readonly walAbs: string;
    readonly id: string;
  },
  wal: C.PromoteWal,
  pl: readonly PlacedTarget[],
  e: unknown,
): Promise<never> => {
  const { r, stageAbs, walAbs, id } = ctx;
  let rb: string | null = null;
  const inc: string[] = [];
  // A locked or unreadable file, which a later try may still put back.
  let io: unknown;
  const originals = new Map<string, string>();
  for (const [t, h, bRel, owned, exp] of [...pl].reverse()) {
    if (!owned) continue;
    const dst = t.d;
    try {
      const dstAbs = await S.walk(r, dst, "fopt");
      const bak = bRel ? await S.walk(r, bRel, "fopt") : null;
      if (bak && !C.isReg(await lstatIn(r, bRel!))) {
        inc.push(bRel!);
        continue;
      }
      const bh = bak ? await hf(bak) : "";
      if (bak && exp !== undefined && (exp === null || !C.eqH(bh, exp))) {
        inc.push(bRel!);
        continue;
      }
      if (bak) originals.set(dst, bh);
      const st = await lstatIn(r, dst);
      if (!st) {
        if (bak) {
          const par = canonRel(NodePath.dirname(dst));
          if (par && par !== ".") await S.walk(r, par, "dmk");
          await restoreExcl(bak, dstAbs, bh);
        } else if (typeof exp === "string") inc.push(dst);
        continue;
      }
      const dh = C.isReg(st) ? await hf(dstAbs) : "";
      if ((bak && dh && C.eqH(dh, bh)) || (!bak && typeof exp === "string" && dh && C.eqH(dh, exp)))
        continue;
      if (
        !dh ||
        !(await C.ownsPromotedDst(r, stageAbs, t, st)) ||
        (!bak && typeof exp === "string")
      ) {
        inc.push(dst);
      } else {
        rb ??= await S.freeDir(r, `${S.BACKUP}/${id}-rollback`, true);
        const rbAbs = await C.mvInRoot(r, `${rb}/${dst}`, dstAbs);
        const sameFile = C.inoKey(await C.lstatBig(rbAbs)) === C.inoKey(st);
        if (!sameFile || !C.eqH(await hf(rbAbs), h)) {
          await restoreExcl(rbAbs, dstAbs).catch(() => undefined);
          inc.push(dst);
        } else if (bak) await restoreExcl(bak, dstAbs, bh);
      }
    } catch (re) {
      if (C.canRetry(re)) io = re;
      inc.push(
        S.isTeamErr(re) && (re.code === "ROLLBACK_INCOMPLETE" || re.code === "UNSAFE_PATH")
          ? re.subject
          : dst,
      );
    }
  }
  const te = S.isTeamErr(e) ? e : null;
  const isInc = te?.code === "ROLLBACK_INCOMPLETE";
  let rep: string | null = null;
  // A crash or failed placement can leave WAL entries outside the caller's placement list.
  for (const t of wal.entries) {
    const bRel = `${wal.meta[4]}/${t.d}`;
    try {
      const bak = await lstatIn(r, bRel);
      if (bak) rep = wal.meta[4];
      if (isInc || inc.length) continue;
      let expected = originals.get(t.d) ?? t.exp;
      if (bak && (!C.isReg(bak) || expected === null)) inc.push(bRel);
      else {
        if (bak && expected === undefined) expected = await hf(await S.walk(r, bRel, "fopt"));
        if (!(await originalIntact(r, t, expected))) inc.push(t.d);
      }
    } catch (re) {
      if (C.canRetry(re)) io = re;
      inc.push(t.d);
    }
  }
  const bad = inc.length > 0 || isInc;
  const code = bad ? "ROLLBACK_INCOMPLETE" : (te?.code ?? "PROMOTE_FAILED");
  const base = bad ? [...(isInc ? [te.subject] : []), ...inc].join(",") : (te?.subject ?? id);
  const baks = [rep, rb].filter(Boolean).join(",");
  const s = baks ? `${base} [backup:${baks}]` : base;
  // The journal stays open, so running this again carries on from here.
  if (io !== undefined) throw err("PROMOTE_FAILED", s, io);
  const verdict = C.TERMINAL_PROMOTE_CODES.has(code) ? { failed: [code, s] } : { rolledBack: true };
  try {
    await S.writePtr(walAbs, { ...wal, ...verdict });
  } catch (cause) {
    const failure = C.canRetry(cause) ? "PROMOTE_FAILED" : "ROLLBACK_INCOMPLETE";
    throw err(failure, `${NodePath.basename(walAbs)},${s}`, cause);
  }
  if (!bad) await cleanSnapsBestEffort(stageAbs, wal.entries);
  throw bad || rep || rb ? err(code, s, e) : e;
};
