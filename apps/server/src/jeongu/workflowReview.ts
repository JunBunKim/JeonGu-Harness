// oxlint-disable effecttsgo/node-builtin-import -- async chunked SHA-256 streaming & realpath containment over staged review files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { WorkflowReviewCardData, type WorkflowReviewItem } from "@t3tools/contracts/workflow";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isPathWithinRoot } from "./claudeSafetyFloor.mjs";
import { getFsErrorCode } from "./workflowRoomLog.ts";
import { resolveReviewCheckProvenance, type WorkflowStepAuditRecord } from "./workflowStepAudit.ts";

const decodeReviewCardOption = Schema.decodeUnknownOption(WorkflowReviewCardData);
const HASH_CHUNK_BYTES = 1024 * 1024;

export class WorkflowReviewHashError extends Schema.TaggedError<WorkflowReviewHashError>()(
  "WorkflowReviewHashError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.reason;
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Decodes `request.data.review` when present and valid, returning `null` otherwise. */
export function extractReviewCardData(request: unknown): WorkflowReviewCardData | null {
  if (!isPlainObject(request)) return null;
  const data = request["data"];
  if (!isPlainObject(data) || !Object.prototype.hasOwnProperty.call(data, "review")) return null;
  if (data["review"] === undefined) return null;
  return Option.getOrNull(decodeReviewCardOption(data["review"]));
}

/** Fail-closed: any choice without explicit `approves: false` counts as approving. */
export function isApprovingChoice(request: unknown, choice: string): boolean {
  if (!isPlainObject(request)) return true;
  const details = request["choiceDetails"];
  if (!Array.isArray(details)) return true;
  const match = details.find((entry) => isPlainObject(entry) && entry["value"] === choice);
  return !(isPlainObject(match) && match["approves"] === false);
}

// Only genuine absence (ENOENT on both realpath and lstat) returns null; dangling links and malformed parents fail.
const tryRealpath = async (filePath: string): Promise<string | null> => {
  try {
    return await NodeFS.promises.realpath(filePath);
  } catch (error) {
    if (getFsErrorCode(error) !== "ENOENT") throw error;
    const exists = await NodeFS.promises.lstat(filePath).then(
      () => true,
      (lstatError) => getFsErrorCode(lstatError) !== "ENOENT",
    );
    if (exists) throw error;
    return null;
  }
};

// On Windows, file-as-parent paths return ENOENT on both realpath and lstat; verify the nearest existing ancestor is a contained directory.
const assertNearestAncestorIsDir = async (targetPath: string, stopAt?: string): Promise<void> => {
  let current = NodePath.dirname(targetPath);
  while (true) {
    if (stopAt !== undefined && current === stopAt) return;
    const real = await tryRealpath(current);
    if (real !== null) {
      if (stopAt !== undefined && !isPathWithinRoot(real, stopAt)) {
        throw Object.assign(new Error("Review path ancestor escapes projectRoot."), {
          code: "EACCES",
        });
      }
      if (!(await NodeFS.promises.stat(real)).isDirectory()) {
        throw Object.assign(new Error("Review path ancestor is not a directory."), {
          code: "ENOTDIR",
        });
      }
      return;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return;
    current = parent;
  }
};

export const hashFileStreaming = (filePath: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const fileHash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on("data", (chunk) => fileHash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(fileHash.digest("hex")));
  });

export const canonRel = (p: string) =>
  NodePath.posix.normalize(p.replaceAll("\\", "/")).replace(/\/+$/u, "");

const feedRecord = (hash: NodeCrypto.Hash, ...parts: ReadonlyArray<string>): void => {
  hash.update(`${parts.length}:`);
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part)}:${part}\0`);
  }
  hash.update("\n");
};

export type ReviewCoverage = Pick<WorkflowReviewCardData, "projectRoot" | "pinnedInputs"> & {
  readonly items: ReadonlyArray<Pick<WorkflowReviewItem, "path" | "targetPath">>;
};

export const computeDigestAsync = async (review: ReviewCoverage): Promise<string> => {
  const hash = NodeCrypto.createHash("sha256");
  const rootRaw = review.projectRoot.trim();
  const realRoot = rootRaw ? await tryRealpath(rootRaw) : null;
  if (rootRaw) {
    if (realRoot === null) {
      await assertNearestAncestorIsDir(NodePath.resolve(rootRaw));
    } else if (!(await NodeFS.promises.stat(realRoot)).isDirectory()) {
      throw Object.assign(new Error("Review projectRoot is not a directory."), {
        code: "ENOTDIR",
      });
    }
  }
  const paths = [
    ...new Set([
      ...review.items.map((item) => item.path),
      ...(review.pinnedInputs ?? []).map((input) => input.path),
    ]),
  ]
    .filter((candidate) => isSafeRelativeSourcePath(candidate))
    .toSorted();

  feedRecord(hash, "review-v1", realRoot === null ? "missing-root" : "ok");
  for (const relPath of [...new Set(paths.map(canonRel))].toSorted()) {
    if (realRoot === null) {
      feedRecord(hash, relPath, "missing");
      continue;
    }
    const candidate = NodePath.resolve(realRoot, relPath);
    const realTarget = await tryRealpath(candidate);
    if (realTarget === null) {
      await assertNearestAncestorIsDir(candidate, realRoot);
      feedRecord(hash, relPath, "missing");
      continue;
    }
    if (!isPathWithinRoot(realTarget, realRoot)) {
      feedRecord(hash, relPath, "escaped");
      continue;
    }
    const stat = await NodeFS.promises.stat(realTarget);
    if (!stat.isFile()) {
      feedRecord(hash, relPath, "non-file");
      continue;
    }
    const fileDigest = await hashFileStreaming(realTarget);
    feedRecord(hash, relPath, "file", fileDigest);
  }
  const norm = (p: string) => (isSafeRelativeSourcePath(p) ? canonRel(p) : p);
  const targets = review.items
    .flatMap((i) => (i.targetPath === undefined ? [] : [[norm(i.path), norm(i.targetPath)]]))
    .toSorted(([a, b], [c, d]) => (a! < c! ? -1 : a! > c! ? 1 : b! < d! ? -1 : b! > d! ? 1 : 0));
  for (const [src, dst] of targets) feedRecord(hash, "target", "map", src!, dst!);
  return hash.digest("hex");
};

/**
 * Deterministic async chunked SHA-256 digest covering all safe `items[].path` and
 * `pinnedInputs[].path` files inside `review.projectRoot`. Handles files of any size (>2 GiB)
 * without blocking the event loop, and fails closed on I/O errors instead of hashing a constant.
 */
export const computeReviewRevisionHash = (
  review: ReviewCoverage,
): Effect.Effect<string, WorkflowReviewHashError> =>
  Effect.tryPromise({
    try: () => computeDigestAsync(review),
    catch: (cause) =>
      new WorkflowReviewHashError({
        reason: "Could not hash review files.",
        cause,
      }),
  });

/** Stamps non-spoofable provenance and status onto every check in a review card. */
export function stampReviewProvenance(
  review: WorkflowReviewCardData,
  audits: ReadonlyArray<WorkflowStepAuditRecord>,
  displayedRevisionHash: string,
): WorkflowReviewCardData {
  if (review.checks === undefined) return review;
  return {
    ...review,
    checks: review.checks.map((entry) => ({
      ...entry,
      ...resolveReviewCheckProvenance(entry, audits, review.producerSteps, displayedRevisionHash),
    })),
  };
}
