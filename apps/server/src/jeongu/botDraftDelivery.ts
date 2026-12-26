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
import { canonRel } from "./workflowReview.ts";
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
      writeRoots.some((dir) => dir !== target && isInside(abs(dir), abs(target)))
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
