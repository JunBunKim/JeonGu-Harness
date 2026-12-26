// oxlint-disable effecttsgo/node-builtin-import -- atomic link/COPYFILE_EXCL placement, WAL validation, and symlink-safe lstat helpers for staged output promotion.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import { canonRel } from "./workflowReview.ts";
import { getFsErrorCode as fsCode } from "./workflowRoomLog.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
const [fs, j, err] = [NodeFS.promises, NodePath.join, S.teamErr];
const RESERVED = /^\.jeongu\/bot-(?:staging|backup)(?:\/|$)/i;
const NO_LINK = /^(EXDEV|EPERM|ENOTSUP|ENOSYS)$/;
const SNAP_RE = /^\.snap-[A-Za-z0-9._-]+$/;
const RO_NF = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
export const TERMINAL_PROMOTE_CODES = new Set(["REVISION_MISMATCH", "ROLLBACK_INCOMPLETE"]);
const TRY_LATER = /^(EBUSY|EAGAIN|EACCES|EPERM|EMFILE|ENFILE|EIO|ENOSPC|ETIMEDOUT)$/;
/** A lock or a busy disk, which a later try can get past. A path that is wrong stays wrong. */
export const canRetry = (e: unknown) => TRY_LATER.test(fsCode(e) ?? "");
export type PromoteTarget = {
  s: string;
  d: string;
  h?: string;
  exp?: string | null;
  noop?: boolean;
  st?: 1 | 2;
  own?: [string | null, string?, 1?];
};
export type PromoteResult = {
  promoted: string[];
  backedUp: { targetPath: string; backupPath: string }[];
  revisionHash: string;
};
export type PromoteWal = {
  meta: [1, string, string, string, string];
  entries: PromoteTarget[];
  done?: PromoteResult;
  failed?: [string, string];
  rolledBack?: boolean;
};
export type AnyStat = NodeFS.Stats | NodeFS.BigIntStats;
export const isReg = (st: AnyStat | null) => Boolean(st?.isFile() && !st.isSymbolicLink());
export const inoKey = (st: AnyStat | null) => (st?.ino ? `${st.dev ?? 0}:${BigInt(st.ino)}` : null);
export const eqH = (a: string, b: string) =>
  a.length === b.length && NodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const safeRel = (p: string) => {
  const c = isSafeRelativeSourcePath(p) ? canonRel(p) : "";
  return c && c !== "." && c !== ".." && !c.startsWith("../") && !c.startsWith("/") ? c : null;
};
export const linkExcl = (s: string, d: string, onFb: (ino: string | null) => Promise<void>) =>
  fs.link(s, d).catch(async (e) => {
    if (!NO_LINK.test(fsCode(e) ?? "")) throw e;
    const buf = await fs.readFile(s);
    const tmp = j(NodePath.dirname(d), `.jeongu-tmp-${NodeCrypto.randomUUID().slice(0, 8)}`);
    const fh = await fs.open(tmp, "wx");
    try {
      const ino = inoKey(await fh.stat({ bigint: true }));
      if (!ino) throw err("PROMOTE_FAILED", NodePath.basename(d));
      await fh.writeFile(buf);
      await fh.close();
      await onFb(ino);
      await fs.link(tmp, d);
    } finally {
      await fh.close().catch(() => 0);
      await fs.unlink(tmp).catch(() => 0);
    }
  });
export const lstatBig = (p: string): Promise<AnyStat | null> =>
  fs.lstat(p, { bigint: true }).catch((e) => (fsCode(e) === "ENOENT" ? null : S.lstatOrNull(p)));
export const backupHoldRel = (rel: string) => {
  const c = safeRel(rel);
  const hRoot = `${S.BACKUP}/.jeongu-hold`;
  if (!c || !c.startsWith(`${S.BACKUP}/`) || c === hRoot || c.startsWith(`${hRoot}/`))
    throw err("UNSAFE_PATH", rel);
  return `${hRoot}/${NodeCrypto.createHash("sha256").update(c.toLowerCase()).digest("hex").slice(0, 12)}/f`;
};
export const mvInRoot = async (r: string, rel: string, src: string) => {
  const [tmpRel, c] = [backupHoldRel(rel), safeRel(rel)!];
  const [dst, tmp, hold] = [j(r, c), j(r, tmpRel), NodePath.dirname(j(r, tmpRel))];
  await S.walk(r, canonRel(NodePath.dirname(c)), "dmk");
  await S.walk(r, `${S.BACKUP}/.jeongu-hold`, "dmk");
  const hSt = await lstatBig(hold);
  if (hSt && (!hSt.isDirectory() || hSt.isSymbolicLink())) throw err("UNSAFE_PATH", tmpRel);
  const rmH = () => fs.rmdir(hold).catch(() => 0);
  const clean = async () => (await fs.unlink(tmp).catch(() => 0), await rmH());
  const okOf = (p: Promise<unknown>) =>
    Promise.allSettled([p]).then(([x]) => x.status === "fulfilled");
  const sameIno = (a: AnyStat | null, b: AnyStat | null) =>
    isReg(a) && isReg(b) && inoKey(a) !== null && inoKey(a) === inoKey(b);
  const sameAt = async (a: AnyStat, p: string) => sameIno(a, await lstatBig(p).catch(() => null));
  const [sSt, dSt] = [await lstatBig(src), await lstatBig(dst)];
  let tSt = hSt ? await lstatBig(tmp) : null;
  if ((tSt && !isReg(tSt)) || (!tSt && sSt && !isReg(sSt)))
    throw err("UNSAFE_PATH", tSt ? tmpRel : rel);
  if (sameIno(tSt, dSt)) return clean().then(() => dst);
  const ex = () => Object.assign(new Error("EEXIST"), { code: "EEXIST" });
  if (sameIno(tSt, sSt)) {
    await (dSt ? clean() : fs.unlink(tmp));
    if (dSt) throw ex();
    tSt = null;
  }
  if (!tSt && !sSt) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  if (!tSt && dSt) throw ex();
  if (!hSt) await fs.mkdir(hold);
  try {
    if (!tSt) {
      const tag = NodeCrypto.randomUUID().slice(0, 8);
      const [p1, p2] = [j(hold, `.p1-${tag}`), j(hold, `.p2-${tag}`)];
      const fh = await fs.open(p1, "wx");
      let p1St: AnyStat | null = null;
      let linked = false;
      try {
        p1St = await fh.stat({ bigint: true }).catch(() => null);
        await fh.close();
        await fs.link(p1, p2);
        linked = true;
      } finally {
        await fh.close().catch(() => 0);
        if (linked || (p1St && (await sameAt(p1St, p2)))) await fs.unlink(p2).catch(() => 0);
        await fs.unlink(p1).catch(() => 0);
      }
      await fs.rename(src, tmp);
    } else if (dSt) throw ex();
    else if (sSt) throw err("ROLLBACK_INCOMPLETE", tmpRel);
    await fs.link(tmp, dst);
    return await clean().then(() => dst);
  } catch (e) {
    if (S.isTeamErr(e) && e.code === "ROLLBACK_INCOMPLETE") throw e;
    const t2 = await lstatBig(tmp).catch(() => "err" as const);
    if (!t2) return (await rmH(), Promise.reject(e));
    if (t2 !== "err" && (await sameAt(t2, dst))) return clean().then(() => dst);
    const nonReg = t2 !== "err" && !isReg(t2);
    const ok = nonReg
      ? !(await lstatBig(src).catch(() => "err")) && (await okOf(fs.rename(tmp, src)))
      : await okOf(fs.link(tmp, src));
    if (!ok && (t2 === "err" || !(await sameAt(t2, src))))
      throw err("ROLLBACK_INCOMPLETE", tmpRel, e);
    await (nonReg ? rmH() : clean());
    throw e;
  }
};

const isStr = (v: unknown): v is string => typeof v === "string";
const neStr = (v: unknown): v is string => isStr(v) && v.length > 0;
const opt = <T>(v: T | undefined, fn: (x: T) => boolean) => v === undefined || fn(v);
const uniq = (xs: readonly unknown[]) => new Set(xs).size === xs.length;
const isOwn = (o: unknown) =>
  Array.isArray(o) &&
  o.length >= 1 &&
  o.length <= 3 &&
  (o[0] === null || neStr(o[0])) &&
  opt(o[1], (s) => isStr(s) && SNAP_RE.test(s)) &&
  opt(o[2], (f) => f === 1);
const isValidTarget = (id: string, e: unknown): e is PromoteTarget => {
  if (!e || typeof e !== "object") return false;
  const t = e as Partial<PromoteTarget>;
  if (!isStr(t.s) || safeRel(t.s) !== t.s || !t.s.startsWith(`${S.STAGING}/${id}/`)) return false;
  if (!isStr(t.d) || safeRel(t.d) !== t.d || RESERVED.test(t.d)) return false;
  if (!opt(t.h, neStr) || !opt(t.exp, (x) => x === null || isStr(x))) return false;
  if (!opt(t.noop, (x) => typeof x === "boolean")) return false;
  return opt(t.st, (x) => (x === 1 || x === 2) && neStr(t.h)) && opt(t.own, isOwn);
};
const isValidDone = (d: unknown, ap: string, bak: string, es: readonly PromoteTarget[]) => {
  if (!d || typeof d !== "object" || !es.every((e) => neStr(e.h) && (e.st === 2 || e.noop)))
    return false;
  const [r, dsts] = [d as Partial<PromoteResult>, new Set(es.map((e) => e.d))];
  if (!Array.isArray(r.promoted) || r.promoted.length !== dsts.size || !uniq(r.promoted))
    return false;
  if (!r.promoted.every((p) => isStr(p) && dsts.has(p))) return false;
  if (!Array.isArray(r.backedUp) || !isStr(r.revisionHash) || !eqH(r.revisionHash, ap))
    return false;
  return (
    uniq(r.backedUp.map((b) => b?.targetPath)) &&
    r.backedUp.every(
      (b) =>
        isStr(b?.targetPath) && dsts.has(b.targetPath) && b.backupPath === `${bak}/${b.targetPath}`,
    )
  );
};
const findPref = (xs: readonly string[]) => {
  const all = new Set(xs);
  for (const p of xs)
    for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1))
      if (all.has(p.slice(0, i))) return p;
  return null;
};
const isValidWal = (p: Partial<PromoteWal>, id: string, sk: string) => {
  const [v, rid, k, ap, bak] = Array.isArray(p.meta) && p.meta.length === 5 ? p.meta : [];
  const m = isStr(bak) ? /^\.jeongu\/bot-backup\/([A-Za-z0-9._-]+)$/.exec(bak)?.[1] : undefined;
  const es = Array.isArray(p.entries) ? p.entries : [];
  if (v !== 1 || rid !== id || k !== sk || !neStr(ap) || !isStr(bak) || !es.length) return false;
  if (m !== `${id}-replaced` && !m?.startsWith(`${id}-replaced-`)) return false;
  if (!es.every((e) => isValidTarget(id, e))) return false;
  const [sks, dk] = [es.map((e) => e.s.toLowerCase()), es.map((e) => e.d.toLowerCase())];
  if (!uniq(sks) || !uniq(dk) || findPref(dk) !== null) return false;
  if ([p.done, p.failed, p.rolledBack || undefined].filter((x) => x !== undefined).length > 1)
    return false;
  if (!opt(p.done, (x) => isValidDone(x, ap, bak, es))) return false;
  if (!opt(p.rolledBack, (x) => typeof x === "boolean")) return false;
  return opt(
    p.failed,
    (f) =>
      Array.isArray(f) &&
      f.length === 2 &&
      isStr(f[0]) &&
      TERMINAL_PROMOTE_CODES.has(f[0]) &&
      neStr(f[1]),
  );
};
export const readPromoteWal = async (walAbs: string, id: string, sk: string) => {
  const st = await S.lstatOrNull(walAbs);
  if (!st) return null;
  if (!isReg(st)) throw err("UNSAFE_PATH", ".promote.json");
  const raw = await fs
    .readFile(walAbs, "utf8")
    .catch((e) => (fsCode(e) === "ENOENT" ? null : Promise.reject(e)));
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as Partial<PromoteWal>;
    if (isValidWal(p, id, sk)) return p as PromoteWal;
  } catch {}
  throw err("UNSAFE_PATH", ".promote.json");
};
export const resolvePromoteTargets = (
  id: string,
  rev: WorkflowReviewCardData,
  ov?: readonly { readonly stagedPath: string; readonly targetPath: string }[],
) => {
  const bySrc = new Map<string, [string, string]>();
  for (const i of rev.items) {
    const [sn, tn] = [safeRel(i.path), i.targetPath ? safeRel(i.targetPath) : null];
    if (!sn || !tn) continue;
    const prev = bySrc.get(sn.toLowerCase());
    if (prev && prev[1] !== tn) throw err("CONFLICTING_TARGET", sn);
    bySrc.set(sn.toLowerCase(), [sn, tn]);
  }
  const pairs: [string, string][] = ov
    ? ov.map((t) => [t.stagedPath, t.targetPath])
    : rev.items.flatMap((i) => (i.targetPath ? [[i.path, i.targetPath]] : []));
  if (!pairs.length) throw err("NO_TARGETS", id);
  const [seen, out]: [Set<string>, PromoteTarget[]] = [new Set(), []];
  for (const [s, tg] of pairs) {
    const [sn, tn] = [safeRel(s), safeRel(tg)];
    const [tk, m] = [tn?.toLowerCase() ?? "", sn ? bySrc.get(sn.toLowerCase()) : undefined];
    const ok = sn && tn && m?.[0] === sn && m[1] === tn && sn.startsWith(`${S.STAGING}/${id}/`);
    if (!ok || RESERVED.test(tn)) throw err("UNSAFE_PATH", `${s}->${tg}`);
    if (seen.has(tk)) throw err("DUPLICATE_TARGET", tn);
    seen.add(tk);
    out.push({ s: sn, d: tn });
  }
  const bad = findPref([...seen]);
  if (bad !== null) throw err("CONFLICTING_TARGET", bad);
  return out;
};
const metaKey = (s: AnyStat | null) =>
  isReg(s) && s?.ino
    ? `${inoKey(s)}:${BigInt(s.size)}:${"mtimeNs" in s ? s.mtimeNs : Math.round(s.mtimeMs * 1e6)}:${"ctimeNs" in s ? s.ctimeNs : Math.round(s.ctimeMs * 1e6)}`
    : null;
export const ownsPromotedDst = async (
  r: string,
  stageAbs: string,
  t: PromoteTarget,
  dSt?: AnyStat | null,
) => {
  const [ino, sn, fb] = t.own ?? [null];
  const dstAbs = safeRel(t.d) ? j(r, t.d) : null;
  const cur = dstAbs ? await lstatBig(dstAbs) : null;
  if (!dstAbs || !t.st || t.noop || !t.h || !isReg(cur) || !ino || inoKey(cur) !== ino)
    return false;
  if (dSt !== undefined && (!isReg(dSt) || inoKey(dSt) !== ino)) return false;
  if (!fb && (!sn || inoKey(await lstatBig(j(stageAbs, sn, t.s))) !== ino)) return false;
  const fh = await fs
    .open(dstAbs, RO_NF)
    .catch((e) => (/^(ENOENT|ELOOP|ENOTDIR)$/.test(fsCode(e) ?? "") ? null : Promise.reject(e)));
  if (!fh) return false;
  try {
    const m1 = metaKey(await fh.stat({ bigint: true }).catch(() => null));
    if (!m1 || !m1.startsWith(`${ino}:`)) return false;
    const h = NodeCrypto.createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false })) h.update(chunk);
    const [m2, m3] = [
      metaKey(await fh.stat({ bigint: true }).catch(() => null)),
      metaKey(await lstatBig(dstAbs)),
    ];
    return eqH(h.digest("hex"), t.h) && m1 === m2 && m1 === m3;
  } finally {
    await fh.close().catch(() => 0);
  }
};
