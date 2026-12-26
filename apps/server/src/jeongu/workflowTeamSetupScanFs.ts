// oxlint-disable effecttsgo/node-builtin-import -- read-only Git probe and root-contained workspace filesystem operations.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { redactSecrets } from "@t3tools/shared/sensitiveContent";
import {
  appendMissingGitignoreEntries,
  ARCHIVE_ID_PATTERN,
  BOT_ID_PATTERN,
} from "@t3tools/shared/teamBlueprint";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isPathWithinRoot } from "./claudeSafetyFloor.mjs";
import { getFsErrorCode, isRoomDomainError, RoomDomainError } from "./workflowRoomLog.ts";

export const fsP = NodeFS.promises;
const READ_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
const EMPTY_OR_DOT_SEGMENT = /(?:^|[\\/])\.{0,2}(?:[\\/]|$)/;
const MAX_DOC_SCAN_BYTES = 512_000;
const MAX_FULL_FILE_BYTES = 1_048_576;
const MAX_HOLD_ENTRIES = 10;
export const RETIRED_REL = ".jeongu/bot-backup/retired-bots";
const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
export const isSafeBotId = (id: string) => BOT_ID_PATTERN.test(id) && !WIN_RESERVED.test(id);
const HOLD_RE = /\b(PAUSE|PAUSED|HOLD|DO NOT PUBLISH|DO NOT RESUME)\b/i;

type BoundedReadResult<Content> =
  | { readonly kind: "missing" }
  | ({ readonly kind: "ok"; readonly truncated: boolean } & Content)
  | { readonly kind: "oversized"; readonly reason: string }
  | { readonly kind: "unreadable"; readonly reason: string };

const excerptAroundMatch = (line: string, index: number, length: number): string => {
  if (line.length <= 160) return line;
  let start = Math.max(0, index - 50);
  const end = Math.min(line.length, Math.max(start + 150, index + length + 90));
  if (end - start < 150) start = Math.max(0, end - 150);
  return `${start > 0 ? "…" : ""}${line.slice(start, end).trim()}${end < line.length ? "…" : ""}`;
};

export const setupFsFail = (problem: string, cause?: unknown) =>
  new RoomDomainError({ problem, cause });

const fsReason = (e: unknown, fallback: string) =>
  isRoomDomainError(e) ? e.problem : (getFsErrorCode(e) ?? fallback);

export const lstatOrNull = async (target: string) =>
  fsP.lstat(target).catch((e: unknown) => {
    if (getFsErrorCode(e) === "ENOENT") return null;
    throw e;
  });

export const ensureRealRoot = async (workspaceRoot: string) => {
  const realRoot = await fsP.realpath(workspaceRoot).catch((e: unknown) => {
    throw setupFsFail("Project workspaceRoot does not exist on disk.", e);
  });
  if (!(await fsP.stat(realRoot)).isDirectory()) {
    throw setupFsFail("Project workspaceRoot is not a directory.");
  }
  return realRoot;
};

export const walkPath = async (realRoot: string, rel: string, createDirs: boolean) => {
  if (/^~|[:\u0000-\u001f\u007f]/.test(rel) || EMPTY_OR_DOT_SEGMENT.test(rel)) {
    throw setupFsFail(`Unsafe relative path "${rel}".`);
  }
  const contained = (target: string) => {
    if (!isPathWithinRoot(target, realRoot))
      throw setupFsFail(`Path "${rel}" escapes workspaceRoot.`);
    return target;
  };
  const segs = rel.split(/[\\/]/);
  let cur = realRoot;
  for (const [i, seg] of segs.entries()) {
    const isLast = i === segs.length - 1;
    cur = NodePath.join(cur, seg);
    const st = await lstatOrNull(cur);
    if (!st) {
      if (!createDirs || isLast) {
        const target = isLast ? cur : NodePath.join(cur, ...segs.slice(i + 1));
        return { abs: contained(target), exists: false as const, stat: null };
      }
      await fsP.mkdir(cur);
      contained(await fsP.realpath(cur));
      continue;
    }
    if (st.isSymbolicLink()) throw setupFsFail(`Symlink not permitted at "${rel}".`);
    if (!isLast && !st.isDirectory()) throw setupFsFail(`Non-directory ancestor in "${rel}".`);
    const real = contained(await fsP.realpath(cur));
    if (isLast) return { abs: real, exists: true as const, stat: st };
    // A missing leaf then keeps its parents' true names, not a Windows short one.
    cur = real;
  }
  return { abs: cur, exists: false as const, stat: null };
};

const readBoundedBytes = async (
  realRoot: string,
  rel: string,
  maxBytes: number,
  allowTruncate: boolean,
): Promise<BoundedReadResult<{ readonly bytes: Buffer }>> => {
  let res: Awaited<ReturnType<typeof walkPath>>;
  try {
    res = await walkPath(realRoot, rel, false);
  } catch (e) {
    return { kind: "unreadable", reason: fsReason(e, "unreadable path") };
  }
  if (!res.exists) return { kind: "missing" };
  if (!res.stat.isFile()) return { kind: "unreadable", reason: "not a regular file" };
  let fh: NodeFS.promises.FileHandle;
  try {
    fh = await fsP.open(res.abs, READ_FLAGS);
  } catch (e) {
    return { kind: "unreadable", reason: getFsErrorCode(e) ?? "could not open file" };
  }
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) return { kind: "unreadable", reason: "not a regular file" };
    if (!allowTruncate && fdStat.size > maxBytes) {
      return { kind: "oversized", reason: `exceeds ${maxBytes} bytes limit` };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const want = Math.min(65_536, maxBytes + 1 - total);
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(chunk, 0, want, total);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const extra = total > maxBytes;
    if (extra && !allowTruncate) {
      return { kind: "oversized", reason: `exceeds ${maxBytes} bytes limit` };
    }
    const raw = Buffer.concat(chunks, total);
    return {
      kind: "ok",
      bytes: raw.subarray(0, Math.min(total, maxBytes)),
      truncated: extra,
    };
  } catch (e) {
    return { kind: "unreadable", reason: getFsErrorCode(e) ?? "read failed" };
  } finally {
    await fh.close();
  }
};

const readBoundedFile = async (
  ...args: Parameters<typeof readBoundedBytes>
): Promise<BoundedReadResult<{ readonly text: string }>> => {
  const res = await readBoundedBytes(...args);
  if (res.kind !== "ok") return res;
  return { kind: "ok", text: res.bytes.toString("utf8"), truncated: res.truncated };
};

export const readBoundedText = async (realRoot: string, rel: string): Promise<string | null> => {
  const res = await readBoundedFile(realRoot, rel, MAX_FULL_FILE_BYTES, false);
  return res.kind === "ok" ? res.text : null;
};

export const readFullBytesStrict = async (
  realRoot: string,
  rel: string,
): Promise<Buffer | null> => {
  const res = await readBoundedBytes(realRoot, rel, MAX_FULL_FILE_BYTES, false);
  if (res.kind === "missing") return null;
  if (res.kind === "ok") return res.bytes;
  throw setupFsFail(`"${rel}": ${res.reason}.`);
};

export const readFullTextStrict = async (realRoot: string, rel: string) =>
  (await readFullBytesStrict(realRoot, rel))?.toString("utf8") ?? null;

export const planGitignoreAppend = (existing: Buffer | null) => {
  // Latin-1 maps each byte to one character, so any encoding can be scanned for the ASCII entries.
  // Git ignores a leading UTF-8 BOM, so the scan does too.
  const text = (existing?.toString("latin1") ?? "").replace(/^\xef\xbb\xbf/, "");
  const { added, nextContents } = appendMissingGitignoreEntries(text);
  const suffix = Buffer.from(nextContents.slice(text.length), "latin1");
  return { added, contents: existing ? Buffer.concat([existing, suffix]) : suffix };
};

export const parseJsonObject = (raw: string | null): Record<string, unknown> | null => {
  if (!raw) return null;
  try {
    const p: unknown = JSON.parse(raw);
    return typeof p === "object" && p !== null && !Array.isArray(p)
      ? (p as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const isInsideGitWorktree = (realRoot: string) =>
  new Promise<boolean>((resolve, reject) => {
    const platform = HostProcess.Platform.defaultValue();
    const env = {
      ...process.env,
      ...VcsProcess.unsetInheritedRepositoryEnv(process.env, platform),
      ...VcsProcess.serverGitConfigEnv(process.env, platform),
      LC_ALL: "C",
    };
    const args = ["--no-optional-locks", "-C", realRoot, "rev-parse", "--is-inside-work-tree"];
    const options = { env, windowsHide: true, timeout: 5_000, maxBuffer: 16_384 };
    NodeChildProcess.execFile("git", args, options, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim() === "true");
      const noRepo = /^fatal: (?:not a git repository|cannot use bare repository)/m;
      if (error.code === "ENOENT" || noRepo.test(stderr)) return resolve(false);
      reject(setupFsFail("Could not determine Git worktree membership.", error));
    });
  });

export async function scanWorkspaceSetupFs(workspaceRoot: string) {
  const realRoot = await ensureRealRoot(workspaceRoot);
  const scanWarnings: string[] = [];
  const isGitRepo = await isInsideGitWorktree(realRoot);
  let missingGitignoreEntries: string[] = [];
  if (isGitRepo) {
    const gi = await readBoundedBytes(realRoot, ".gitignore", MAX_FULL_FILE_BYTES, false);
    if (gi.kind === "missing") missingGitignoreEntries = [...planGitignoreAppend(null).added];
    else if (gi.kind === "ok") missingGitignoreEntries = [...planGitignoreAppend(gi.bytes).added];
    else scanWarnings.push(`.gitignore: ${gi.reason}`);
  }
  const [decisionsRes, handoffRes, agentsRes] = await Promise.all([
    readBoundedFile(realRoot, "decisions.md", MAX_DOC_SCAN_BYTES, true),
    readBoundedFile(realRoot, "HANDOFF.md", MAX_DOC_SCAN_BYTES, true),
    readBoundedFile(realRoot, "AGENTS.md", MAX_DOC_SCAN_BYTES, true),
  ]);
  const holds: string[] = [];
  const warnIncomplete = (message: string) => {
    scanWarnings.push(message);
    holds.push(message);
  };
  let extraHoldMatches = 0;
  for (const [label, doc] of [
    ["decisions.md", decisionsRes],
    ["HANDOFF.md", handoffRes],
    ["AGENTS.md", agentsRes],
  ] as const) {
    if (doc.kind === "missing") continue;
    if (doc.kind !== "ok") {
      warnIncomplete(`${label}: incomplete hold scan (${doc.reason}); review manually.`);
      continue;
    }
    for (const line of doc.text.split(/\r?\n/)) {
      if (!HOLD_RE.test(line)) continue;
      // Before the cut below, which could leave a secret without the start that gives it away.
      const clean = redactSecrets(line.trim());
      const match = HOLD_RE.exec(clean);
      if (!match) continue;
      const entry = `${label} (candidate): ${excerptAroundMatch(clean, match.index, match[0].length)}`;
      if (holds.includes(entry)) continue;
      if (holds.length < MAX_HOLD_ENTRIES) holds.push(entry);
      else extraHoldMatches++;
    }
    if (doc.truncated) {
      warnIncomplete(
        `${label}: incomplete hold scan (truncated at ${MAX_DOC_SCAN_BYTES} bytes); review remainder manually.`,
      );
    }
  }
  if (extraHoldMatches > 0) {
    warnIncomplete(
      `…and ${extraHoldMatches} more candidate hold line(s) across project docs; review manually.`,
    );
  }

  const detectedCheckers: Array<{ label: string; command: string; args: string[] }> = [];
  const isMarkerFile = async (name: string) =>
    (await lstatOrNull(NodePath.join(realRoot, name)))?.isFile();
  const pkgRes = await readBoundedFile(realRoot, "package.json", MAX_FULL_FILE_BYTES, false);
  const pkg = pkgRes.kind === "ok" ? parseJsonObject(pkgRes.text) : null;
  if (pkgRes.kind === "oversized" || pkgRes.kind === "unreadable") {
    scanWarnings.push(`package.json: ${pkgRes.reason}`);
  } else if (pkgRes.kind === "ok" && !pkg) {
    scanWarnings.push("package.json: invalid JSON object");
  }
  const scripts =
    pkg && typeof pkg.scripts === "object" && pkg.scripts !== null
      ? (pkg.scripts as Record<string, unknown>)
      : null;
  if (scripts) {
    const runner = (await isMarkerFile("pnpm-lock.yaml")) ? "pnpm" : "npm";
    for (const name of ["check", "typecheck", "lint", "test"]) {
      if (typeof scripts[name] === "string" && scripts[name].trim()) {
        const args = ["run", name];
        detectedCheckers.push({ label: `${runner} run ${name}`, command: runner, args });
      }
    }
  }
  for (const [marker, label, command, args] of [
    ["pyproject.toml", "pytest", "pytest", []],
    ["Cargo.toml", "cargo test", "cargo", ["test"]],
    ["go.mod", "go test ./...", "go", ["test", "./..."]],
  ] as const) {
    if (await isMarkerFile(marker)) {
      detectedCheckers.push({ label, command, args: [...args] });
    }
  }

  const teamJsonRes = await readBoundedFile(realRoot, "team/team.json", MAX_FULL_FILE_BYTES, false);
  const teamJsonObj = teamJsonRes.kind === "ok" ? parseJsonObject(teamJsonRes.text) : null;
  if (teamJsonRes.kind === "oversized" || teamJsonRes.kind === "unreadable") {
    scanWarnings.push(`team/team.json: ${teamJsonRes.reason}`);
  } else if (teamJsonRes.kind === "ok" && !teamJsonObj) {
    scanWarnings.push("team/team.json: invalid JSON object");
  }
  const configuredWorkflowName =
    teamJsonObj && typeof teamJsonObj.teamWorkflow === "string" && teamJsonObj.teamWorkflow.trim()
      ? teamJsonObj.teamWorkflow.trim()
      : null;

  const botDirectories = async (rel: string, label = rel) => {
    try {
      const dir = await walkPath(realRoot, rel, false);
      if (!dir.exists) return [];
      if (!dir.stat.isDirectory()) throw setupFsFail("not a directory");
      const names: string[] = [];
      for (const entry of await fsP.readdir(dir.abs, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) scanWarnings.push(`${rel}/${entry.name}: symlink skipped`);
        else if (entry.isDirectory()) names.push(entry.name);
      }
      return names;
    } catch (e) {
      scanWarnings.push(`${label}: ${fsReason(e, "unreadable")}`);
      return [];
    }
  };

  const activeBots: Array<{
    id: string;
    name: string;
    job: string;
    primary: boolean;
    paused: boolean;
    writeRoots: string[];
  }> = [];
  for (const id of await botDirectories("team", "team/")) {
    if (!isSafeBotId(id)) continue;
    const profRel = `team/${id}/profile.json`;
    const profRes = await readBoundedFile(realRoot, profRel, MAX_FULL_FILE_BYTES, false);
    if (profRes.kind === "missing") continue;
    if (profRes.kind !== "ok") {
      scanWarnings.push(`${profRel}: ${profRes.reason}`);
      continue;
    }
    const prof = parseJsonObject(profRes.text);
    if (!prof || prof.id !== id || typeof prof.name !== "string" || typeof prof.job !== "string") {
      scanWarnings.push(`${profRel}: invalid profile JSON`);
      continue;
    }
    const rawRoots = Array.isArray(prof.promotionRoots)
      ? prof.promotionRoots
      : Array.isArray(prof.writeRoots)
        ? prof.writeRoots
        : [];
    activeBots.push({
      id,
      name: prof.name,
      job: prof.job,
      primary: prof.primary === true,
      paused: prof.paused === true,
      writeRoots: rawRoots.filter((r): r is string => typeof r === "string"),
    });
  }
  activeBots.sort((a, b) => Number(b.primary) - Number(a.primary) || a.id.localeCompare(b.id));

  const retiredBots: Array<{
    archiveId: string;
    botId: string;
    name: string | null;
    retiredAt: string;
    hasWorkflowSnapshot: boolean;
  }> = [];
  for (const archiveId of await botDirectories(RETIRED_REL)) {
    if (!ARCHIVE_ID_PATTERN.test(archiveId)) continue;
    const manRel = `${RETIRED_REL}/${archiveId}/manifest.json`;
    const manRes = await readBoundedFile(realRoot, manRel, MAX_FULL_FILE_BYTES, false);
    if (manRes.kind === "missing") continue;
    if (manRes.kind !== "ok") {
      scanWarnings.push(`${manRel}: ${manRes.reason}`);
      continue;
    }
    const man = parseJsonObject(manRes.text);
    if (
      !man ||
      typeof man.botId !== "string" ||
      !isSafeBotId(man.botId) ||
      (man.restoredAt !== null && typeof man.restoredAt !== "string")
    ) {
      scanWarnings.push(`${manRel}: invalid manifest JSON`);
      continue;
    }
    if (man.restoredAt !== null) continue;
    retiredBots.push({
      archiveId,
      botId: man.botId,
      name: typeof man.name === "string" ? man.name : null,
      retiredAt: typeof man.retiredAt === "string" ? man.retiredAt : "",
      hasWorkflowSnapshot: man.hasWorkflowSnapshot === true,
    });
  }
  retiredBots.sort(
    (a, b) => b.retiredAt.localeCompare(a.retiredAt) || b.archiveId.localeCompare(a.archiveId),
  );
  return {
    isGitRepo,
    missingGitignoreEntries,
    hasDecisionsMd: decisionsRes.kind !== "missing",
    decisionsExcerpt:
      decisionsRes.kind === "ok"
        ? redactSecrets(decisionsRes.text.trim().slice(0, 8_000)).slice(0, 600)
        : null,
    activeHolds: holds,
    scanWarnings,
    detectedCheckers,
    hasTeamJson: teamJsonRes.kind !== "missing",
    configuredWorkflowName,
    activeBots,
    retiredBots,
  };
}
