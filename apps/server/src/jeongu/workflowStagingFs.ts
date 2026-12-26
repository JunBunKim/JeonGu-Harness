// oxlint-disable effecttsgo/node-builtin-import -- symlink-safe staging directory walk, locking, and crash-idempotent reject archival.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { normalizeProjectPathForComparison as normCmp } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RunContext, step } from "../workflows/workflow.ts";
import { isPathWithinRoot } from "./claudeSafetyFloor.mjs";
import { getFsErrorCode } from "./workflowRoomLog.ts";
import { WorkflowTeamError } from "./workflowTeamHelpers.ts";

const fs = NodeFS.promises;
const SAFE_RUN = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const [STAGING, BACKUP] = [".jeongu/bot-staging", ".jeongu/bot-backup"];
const isTeamErr = Schema.is(WorkflowTeamError);
const teamErr = (code: string, subject: string, cause?: unknown) =>
  new WorkflowTeamError({ code, subject, ...(cause === undefined ? {} : { cause }) });
const lstatOrNull = (p: string) =>
  fs.lstat(p).catch((e) => (getFsErrorCode(e) === "ENOENT" ? null : Promise.reject(e)));
const wrapFs = <A>(fn: () => Promise<A>, code: string, subject: string) =>
  Effect.tryPromise({ try: fn, catch: (e) => (isTeamErr(e) ? e : teamErr(code, subject, e)) });
const requireRunId = (raw?: string) =>
  Effect.flatMap(RunContext, (r) => {
    const id = (raw ?? r.runId).trim();
    return SAFE_RUN.test(id) && id === r.runId
      ? Effect.succeed(id)
      : Effect.fail(teamErr("INVALID_RUN_ID", id));
  });
const ArchivedResult = Schema.Struct({ archivedTo: Schema.String });
const safeRoot = async (root: string, other?: string) => {
  const real = root.trim() ? await fs.realpath(root.trim()) : "";
  if (!real || !(await fs.stat(real)).isDirectory()) throw teamErr("UNSAFE_PATH", "projectRoot");
  if (other !== undefined) {
    const o = other.trim() ? await fs.realpath(other.trim()) : "";
    if (!o || normCmp(o) !== normCmp(real)) throw teamErr("UNSAFE_PATH", "projectRoot");
  }
  return real;
};
const walk = async (root: string, rel: string, mode: "dmk" | "dreq" | "fopt") => {
  const parts = rel.split("/").filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = NodePath.join(cur, parts[i]!);
    const [st, leaf] = [await lstatOrNull(cur), mode === "fopt" && i === parts.length - 1];
    if (st === null) {
      if (mode === "fopt") break;
      if (mode === "dmk") await fs.mkdir(cur);
      else throw teamErr("MISSING_FILE", rel);
    } else if (st.isSymbolicLink() || (!leaf && !st.isDirectory()))
      throw teamErr("UNSAFE_PATH", rel);
  }
  const abs = NodePath.resolve(root, rel);
  if (!isPathWithinRoot(abs, root)) throw teamErr("UNSAFE_PATH", rel);
  if (mode === "fopt" && (await lstatOrNull(abs)) === null) return abs;
  const out = await fs.realpath(abs);
  if (!isPathWithinRoot(out, root)) throw teamErr("UNSAFE_PATH", rel);
  return out;
};
const freeDir = async (root: string, base: string, create = true) => {
  await walk(root, BACKUP, "dmk");
  for (let i = 0; i < 8; i++) {
    const rel = i === 0 ? base : `${base}-${NodeCrypto.randomUUID().slice(0, 8)}`;
    const abs = NodePath.join(root, rel);
    const ok = create
      ? await fs
          .mkdir(abs)
          .then(() => true)
          .catch((e) => (getFsErrorCode(e) === "EEXIST" ? false : Promise.reject(e)))
      : (await lstatOrNull(abs)) === null;
    if (ok) return rel;
  }
  throw teamErr("BACKUP_COLLISION", base);
};
const rootLocks = new Map<string, Promise<void>>();
const withLockedRoot = <A>(
  getRoot: () => Promise<string>,
  code: string,
  id: string,
  fn: (root: string) => Effect.Effect<A, WorkflowTeamError>,
) =>
  Effect.flatMap(wrapFs(getRoot, code, id), (root) =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const key = normCmp(root);
        const prev = rootLocks.get(key) ?? Promise.resolve();
        const { promise, resolve } = Promise.withResolvers<void>();
        const tail = prev.then(() => promise);
        rootLocks.set(key, tail);
        await prev;
        return () => {
          resolve();
          if (rootLocks.get(key) === tail) rootLocks.delete(key);
        };
      }),
      () => fn(root),
      (rel) => Effect.sync(rel),
    ),
  );

type RejectPtr = {
  version: 1;
  runId: string;
  stepKey: string;
  stagingPath: string;
  destDir: string;
};
const isOwnedRejectDest = (destDir: string, id: string) => {
  const m = /^\.jeongu\/bot-backup\/([A-Za-z0-9._-]+)\/staged$/.exec(destDir);
  return (
    !!m &&
    SAFE_RUN.test(m[1]!) &&
    (m[1] === `${id}-rejected` || m[1]!.startsWith(`${id}-rejected-`))
  );
};
const writePtr = async (ptrAbs: string, rec: unknown) => {
  const tmp = `${ptrAbs}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(rec), { encoding: "utf8", flush: true });
  await fs.rename(tmp, ptrAbs);
};
const readPtr = async (ptrAbs: string, exp: Omit<RejectPtr, "version" | "destDir">) => {
  const st = await lstatOrNull(ptrAbs);
  if (st === null) return null;
  if (!st.isFile() || st.isSymbolicLink()) throw teamErr("UNSAFE_PATH", ".reject.json");
  const raw = await fs
    .readFile(ptrAbs, "utf8")
    .catch((e) => (getFsErrorCode(e) === "ENOENT" ? null : Promise.reject(e)));
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as Partial<RejectPtr>;
    const ok =
      p.version === 1 &&
      p.runId === exp.runId &&
      p.stepKey === exp.stepKey &&
      p.stagingPath === exp.stagingPath;
    return ok && typeof p.destDir === "string" && isOwnedRejectDest(p.destDir, exp.runId)
      ? (p as RejectPtr)
      : null;
  } catch {
    return null;
  }
};

/** Moves a run's staging folder into the backup area. Asked again, it says where that was. */
export const archiveStagingFolder = Effect.fn("team.archiveStagingFolder")(function* (input: {
  projectRoot: string;
  runId: string;
  stepName: string;
}) {
  const { runId: id, stepName } = input;
  const stepHash = NodeCrypto.createHash("sha256").update(stepName).digest("hex").slice(0, 12);
  const mv = async (root: string) => {
    const stagingPath = `${STAGING}/${id}`;
    const exp = { runId: id, stepKey: stepName, stagingPath };
    if ((await lstatOrNull(NodePath.join(root, BACKUP))) !== null) await walk(root, BACKUP, "dreq");
    const ptrAbs = NodePath.join(root, `${BACKUP}/.reject-${id}-${stepHash}.json`);
    const rec = await readPtr(ptrAbs, exp);
    const parRel = rec ? NodePath.dirname(rec.destDir).replaceAll("\\", "/") : "";
    const parSt = rec ? await lstatOrNull(NodePath.join(root, parRel)) : null;
    if ((await lstatOrNull(NodePath.join(root, stagingPath))) === null) {
      const dstSt =
        rec && parSt?.isDirectory() && !parSt.isSymbolicLink()
          ? await lstatOrNull(NodePath.join(root, rec.destDir))
          : null;
      if (rec && dstSt?.isDirectory() && !dstSt.isSymbolicLink()) {
        await walk(root, rec.destDir, "dreq");
        return { archivedTo: rec.destDir };
      }
      throw teamErr("MISSING_FILE", stagingPath);
    }
    const src = await walk(root, stagingPath, "dreq");
    let destDir: string | null = null;
    const emptyPar =
      parSt === null ||
      (!parSt.isSymbolicLink() &&
        parSt.isDirectory() &&
        !(await fs.readdir(NodePath.join(root, parRel))).length);
    if (rec && emptyPar) {
      await walk(root, parRel, "dmk");
      destDir = rec.destDir;
    }
    if (destDir === null) {
      destDir = `${await freeDir(root, `${BACKUP}/${id}-rejected`)}/staged`;
      await writePtr(ptrAbs, { version: 1, ...exp, destDir });
    }
    await fs.rename(src, NodePath.join(root, destDir));
    return { archivedTo: destDir };
  };
  const run = (root: string) =>
    Effect.uninterruptible(wrapFs(() => mv(root), "ARCHIVE_FAILED", id));
  return yield* withLockedRoot(() => safeRoot(input.projectRoot), "ARCHIVE_FAILED", id, run);
});

export const archiveRejectedStagingRun = Effect.fn("team.archiveRejectedStaging")(
  function* (input: { projectRoot: string; runId?: string; stepName?: string }) {
    const runId = yield* requireRunId(input.runId);
    const stepName = input.stepName ?? "archive-rejected-staging";
    return yield* step(
      stepName,
      { returns: ArchivedResult, retry: { times: 0 } },
      archiveStagingFolder({ projectRoot: input.projectRoot, runId, stepName }),
    );
  },
);

export const stagingFsInternals = {
  BACKUP,
  SAFE_RUN,
  STAGING,
  freeDir,
  isTeamErr,
  lstatOrNull,
  requireRunId,
  safeRoot,
  teamErr,
  walk,
  withLockedRoot,
  wrapFs,
  writePtr,
};
