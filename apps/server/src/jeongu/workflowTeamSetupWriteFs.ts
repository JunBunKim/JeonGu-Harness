// oxlint-disable effecttsgo/node-builtin-import -- backup-first blueprint writes and reversible bot retirement archive helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { BotTeamSettings } from "@t3tools/shared/botTeamSettings";
import { ARCHIVE_ID_PATTERN } from "@t3tools/shared/teamBlueprint";

import { isPathWithinRoot } from "./claudeSafetyFloor.mjs";
import { getFsErrorCode } from "./workflowRoomLog.ts";
import {
  ensureRealRoot,
  fsP,
  isInsideGitWorktree,
  isSafeBotId,
  lstatOrNull,
  parseJsonObject,
  planGitignoreAppend,
  readBoundedText,
  readFullBytesStrict,
  readFullTextStrict,
  RETIRED_REL,
  setupFsFail,
  walkPath,
} from "./workflowTeamSetupScanFs.ts";

type Undo = () => Promise<void>;

const rollback = async (undo: Undo[], cause: unknown, problem: string): Promise<never> => {
  const failures: unknown[] = [];
  for (const revert of undo.reverse()) {
    try {
      await revert();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw setupFsFail(problem, new AggregateError(failures, "Rollback failed", { cause }));
  throw cause;
};

const sameRevision = (before: NodeFS.Stats | null, after: NodeFS.Stats | null) =>
  before === null || after === null
    ? before === after
    : before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs;

const unlinkUnchanged = async (abs: string, expected: NodeFS.Stats) => {
  if (!sameRevision(expected, await lstatOrNull(abs)))
    throw setupFsFail("File changed before rollback.");
  await fsP.unlink(abs);
};

const writeFileAtomic = async (
  abs: string,
  contents: string | Buffer | { backup: string; previous: NodeFS.Stats },
  setup?: { undo: Undo[]; previous: NodeFS.Stats | null; backup: string | undefined },
): Promise<void> => {
  const tmp = NodePath.join(NodePath.dirname(abs), `.jeongu-tmp-${NodeCrypto.randomUUID()}`);
  const isNewContent = typeof contents === "string" || Buffer.isBuffer(contents);
  let created = false;
  try {
    if (isNewContent) {
      const handle = await fsP.open(tmp, "wx");
      created = true;
      try {
        await handle.writeFile(contents, "utf8");
      } finally {
        await handle.close();
      }
    } else {
      await fsP.copyFile(contents.backup, tmp, NodeFS.constants.COPYFILE_EXCL);
      created = true;
    }
    const published = setup && (await fsP.lstat(tmp));
    const cur = await lstatOrNull(abs);
    if (cur && (cur.isSymbolicLink() || !cur.isFile()))
      throw setupFsFail("Target path is not a regular file.");
    const expected = isNewContent ? setup?.previous : contents.previous;
    if (expected !== undefined && !sameRevision(expected, cur))
      throw setupFsFail("Team file changed during setup or rollback.");
    if (setup && !cur) {
      // Publish without replacing an owner file created since planning.
      await fsP.link(tmp, abs);
    } else {
      await fsP.rename(tmp, abs);
      created = false;
    }
    if (setup && published) {
      const { backup } = setup;
      setup.undo.push(() =>
        backup
          ? writeFileAtomic(abs, { backup, previous: published })
          : unlinkUnchanged(abs, published),
      );
    }
  } finally {
    if (created) await fsP.unlink(tmp);
  }
};

const allocateUniqueDir = async (
  realRoot: string,
  baseRel: string,
): Promise<{ rel: string; abs: string }> => {
  for (let i = 0; i < 100; i++) {
    const rel = i === 0 ? baseRel : `${baseRel}-${i + 1}`;
    await walkPath(realRoot, `${NodePath.posix.dirname(rel)}/.placeholder`, true);
    const cur = await walkPath(realRoot, rel, false);
    if (cur.exists) continue;
    try {
      await fsP.mkdir(cur.abs);
      const real = await fsP.realpath(cur.abs);
      if (!isPathWithinRoot(real, realRoot))
        throw setupFsFail(`Directory "${rel}" escapes workspaceRoot.`);
      return { rel, abs: real };
    } catch (e) {
      if (getFsErrorCode(e) === "EEXIST") continue;
      throw e;
    }
  }
  throw setupFsFail(`Could not allocate directory "${baseRel}".`);
};

const checkAndCopyTree = async (
  realRoot: string,
  srcAbs: string,
  stage?: { abs: string; undo: Undo[] },
): Promise<void> => {
  for (const entry of await fsP.readdir(srcAbs, { withFileTypes: true })) {
    const s = NodePath.join(srcAbs, entry.name);
    const dest = stage && { abs: NodePath.join(stage.abs, entry.name), undo: stage.undo };
    const st = await fsP.lstat(s);
    if (st.isSymbolicLink()) throw setupFsFail(`Symlink not permitted inside "${entry.name}".`);
    const realS = await fsP.realpath(s);
    if (!isPathWithinRoot(realS, realRoot))
      throw setupFsFail(`"${entry.name}" escapes workspaceRoot.`);
    if (st.isDirectory()) {
      if (dest) {
        await fsP.mkdir(dest.abs);
        dest.undo.push(() => fsP.rmdir(dest.abs));
      }
      await checkAndCopyTree(realRoot, realS, dest);
    } else if (!st.isFile()) throw setupFsFail(`Unsupported non-regular file "${entry.name}".`);
    else if (dest) {
      await fsP.copyFile(realS, dest.abs, NodeFS.constants.COPYFILE_EXCL);
      const copied = await fsP.lstat(dest.abs);
      dest.undo.push(() => unlinkUnchanged(dest.abs, copied));
    }
  }
};

type TeamFiles = ReadonlyArray<{ readonly rel: string; readonly contents: string }>;

const planWorkspaceTeamWrites = async (realRoot: string, files: TeamFiles) => {
  const isGitRepo = await isInsideGitWorktree(realRoot);
  const toWrite: Array<{ rel: string; contents: string | Buffer }> = [...files];
  let gitignoreAdded: ReadonlyArray<string> = [];
  if (isGitRepo) {
    const next = planGitignoreAppend(await readFullBytesStrict(realRoot, ".gitignore"));
    if (next.added.length > 0) {
      gitignoreAdded = next.added;
      toWrite.push({ rel: ".gitignore", contents: next.contents });
    }
  }
  const resolved = [];
  for (const file of toWrite) {
    const cur = await walkPath(realRoot, file.rel, false);
    if (cur.exists && !cur.stat.isFile())
      throw setupFsFail(`Target "${file.rel}" is not a regular file.`);
    resolved.push({ ...file, cur });
  }
  return { resolved, gitignoreAdded };
};

export async function validateWorkspaceTeamWriteTargets(workspaceRoot: string, files: TeamFiles) {
  const realRoot = await ensureRealRoot(workspaceRoot);
  await planWorkspaceTeamWrites(realRoot, files);
}

interface TeamFilesWritten {
  readonly writtenFiles: string[];
  readonly backupDir: string | null;
  readonly gitignoreAdded: string[];
}

export const writeWorkspaceTeamFiles = (root: string, files: TeamFiles, nowIso: string) =>
  commitWithTeamFiles(root, files, nowIso, async (written) => written);

/** Saves `files`, then runs `commit`. If either fails, every file goes back to what it was. */
export async function commitWithTeamFiles<A>(
  workspaceRoot: string,
  files: TeamFiles,
  nowIso: string,
  commit: (written: TeamFilesWritten) => Promise<A>,
): Promise<A> {
  const realRoot = await ensureRealRoot(workspaceRoot);
  const { resolved, gitignoreAdded } = await planWorkspaceTeamWrites(realRoot, files);
  const stamp = nowIso.replace(/[:.]/g, "-");
  let backup: { rel: string; abs: string } | null = null;
  const backups = new Map<string, string>();
  for (const entry of resolved) {
    if (!entry.cur.exists) continue;
    backup ??= await allocateUniqueDir(realRoot, `.jeongu/bot-backup/setup-${stamp}`);
    const bakTarget = await walkPath(realRoot, `${backup.rel}/${entry.rel}`, true);
    await fsP.copyFile(entry.cur.abs, bakTarget.abs, NodeFS.constants.COPYFILE_EXCL);
    backups.set(entry.rel, bakTarget.abs);
  }
  const writtenFiles: string[] = [];
  const undo: Undo[] = [];
  try {
    for (const entry of resolved) {
      const segments = entry.rel.split("/");
      for (let i = 1; i < segments.length; i++) {
        const dir = await walkPath(realRoot, segments.slice(0, i).join("/"), false);
        if (dir.exists) continue;
        await fsP.mkdir(dir.abs);
        undo.push(() => fsP.rmdir(dir.abs));
      }
      const target = await walkPath(realRoot, entry.rel, false);
      await writeFileAtomic(target.abs, entry.contents, {
        undo,
        previous: entry.cur.stat,
        backup: backups.get(entry.rel),
      });
      writtenFiles.push(entry.rel);
    }
    return await commit({
      writtenFiles,
      backupDir: backup?.rel ?? null,
      gitignoreAdded: [...gitignoreAdded],
    });
  } catch (e) {
    const recovery = backup ? ` Backups are in "${backup.rel}".` : "";
    return rollback(undo, e, `Team setup failed and rollback was incomplete.${recovery}`);
  }
}

/** Edits only `paused`, so the rest of the profile still matches what was accepted. */
export async function setWorkspaceBotPaused(realRoot: string, botId: string, paused: boolean) {
  const rel = `team/${botId}/profile.json`;
  const { abs, stat } = await walkPath(realRoot, rel, false);
  const profile = parseJsonObject(await readFullTextStrict(realRoot, rel));
  if (profile?.id !== botId) throw setupFsFail(`Bot "${botId}" has no readable profile in team/.`);
  if (profile.paused === paused || (!paused && profile.paused === undefined)) return;
  const { paused: _previous, ...rest } = profile;
  const next = paused ? { ...rest, paused } : rest;
  const contents = `${JSON.stringify(next, null, 2)}\n`;
  await writeFileAtomic(abs, contents, { undo: [], previous: stat, backup: undefined });
}

export async function retireWorkspaceBot(
  workspaceRoot: string,
  botId: string,
  nowIso: string,
  maker: BotTeamSettings["makers"][number] | null,
) {
  if (!isSafeBotId(botId)) throw setupFsFail(`Invalid botId "${botId}".`);
  const realRoot = await ensureRealRoot(workspaceRoot);
  const botDir = await walkPath(realRoot, `team/${botId}`, false);
  if (!botDir.exists || !botDir.stat.isDirectory()) {
    throw setupFsFail(`Bot "${botId}" was not found under team/.`);
  }
  await checkAndCopyTree(realRoot, botDir.abs);
  const prof = parseJsonObject(await readBoundedText(realRoot, `team/${botId}/profile.json`));
  const stamp = nowIso.replace(/[:.]/g, "-");
  const archive = await allocateUniqueDir(realRoot, `${RETIRED_REL}/${stamp}-${botId}`);
  const archiveId = NodePath.basename(archive.abs);
  const botDest = NodePath.join(archive.abs, "bot");
  const manifest = {
    version: 1,
    archiveId,
    botId,
    name: typeof prof?.name === "string" ? prof.name : null,
    retiredAt: nowIso,
    // The bot's own entry in team/settings.json, which a restore puts back.
    maker,
    restoredAt: null,
  };
  const manifestPath = NodePath.join(archive.abs, "manifest.json");
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  try {
    await fsP.rename(botDir.abs, botDest);
  } catch (e) {
    const dest = await lstatOrNull(botDest);
    if (dest?.dev !== botDir.stat.dev || dest.ino !== botDir.stat.ino)
      await fsP.unlink(manifestPath);
    throw e;
  }
  return { archiveId, botId, archivePath: archive.rel, workflowArchived: false };
}

export async function prepareRestoreWorkspaceRetiredBot(workspaceRoot: string, archiveId: string) {
  if (!ARCHIVE_ID_PATTERN.test(archiveId)) throw setupFsFail(`Invalid archiveId "${archiveId}".`);
  const realRoot = await ensureRealRoot(workspaceRoot);
  const archRel = `${RETIRED_REL}/${archiveId}`;
  const archDir = await walkPath(realRoot, archRel, false);
  if (!archDir.exists || !archDir.stat.isDirectory()) {
    throw setupFsFail(`Retired bot archive "${archiveId}" was not found.`);
  }
  const man = parseJsonObject(await readBoundedText(realRoot, `${archRel}/manifest.json`));
  if (!man || typeof man.botId !== "string" || !isSafeBotId(man.botId)) {
    throw setupFsFail(`Archive "${archiveId}" has an invalid manifest.`);
  }
  // Loose JSON from inside the project: its settings entry must be for the bot being restored.
  if (man.maker != null && (man.maker as { id?: unknown }).id !== man.botId)
    throw setupFsFail(`Archive "${archiveId}" has an invalid manifest.`);
  if (man.restoredAt !== null) throw setupFsFail(`Archive "${archiveId}" was already restored.`);
  const botId = man.botId;
  const srcBot = await walkPath(realRoot, `${archRel}/bot`, false);
  if (!srcBot.exists || !srcBot.stat.isDirectory()) {
    throw setupFsFail(`Archive "${archiveId}" is missing its bot directory.`);
  }
  await checkAndCopyTree(realRoot, srcBot.abs);
  const dstRel = `team/${botId}`;
  if ((await walkPath(realRoot, dstRel, false)).exists) {
    throw setupFsFail(`Cannot restore "${botId}": "${dstRel}" already exists.`);
  }
  return {
    realRoot,
    archDirAbs: archDir.abs,
    srcBotAbs: srcBot.abs,
    man,
    archiveId,
    botId,
    dstRel,
  };
}

export async function commitRestoreWorkspaceRetiredBot(
  prep: Awaited<ReturnType<typeof prepareRestoreWorkspaceRetiredBot>>,
  nowIso: string,
) {
  const existingDst = await walkPath(prep.realRoot, prep.dstRel, true);
  if (existingDst.exists) {
    throw setupFsFail(`Cannot restore "${prep.botId}": "${prep.dstRel}" already exists.`);
  }
  const { abs: stageDir } = await allocateUniqueDir(
    prep.realRoot,
    `team/.jeongu-restore-${NodeCrypto.randomUUID()}`,
  );
  const undo: Undo[] = [() => fsP.rmdir(stageDir)];
  let placed = false;
  try {
    await checkAndCopyTree(prep.realRoot, prep.srcBotAbs, { abs: stageDir, undo });
    if (await lstatOrNull(existingDst.abs)) {
      throw setupFsFail(`Cannot restore "${prep.botId}": "${prep.dstRel}" already exists.`);
    }
    await fsP.rename(stageDir, existingDst.abs);
    placed = true;
    const nextManifest = { ...prep.man, restoredAt: nowIso };
    await writeFileAtomic(
      NodePath.join(prep.archDirAbs, "manifest.json"),
      `${JSON.stringify(nextManifest, null, 2)}\n`,
    );
  } catch (e) {
    if (placed) {
      try {
        await fsP.rename(existingDst.abs, stageDir);
      } catch (failure) {
        throw setupFsFail("Could not roll back restored bot.", new AggregateError([e, failure]));
      }
    }
    return rollback(undo, e, "Bot restore failed and staging rollback was incomplete.");
  }
  const { archiveId, botId, dstRel: restoredPath } = prep;
  return { archiveId, botId, restoredPath, workflowRestored: false };
}
