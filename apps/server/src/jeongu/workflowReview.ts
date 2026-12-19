// oxlint-disable effecttsgo/node-builtin-import -- synchronous SHA-256 digest & realpath containment over staged review files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { WorkflowReviewCardData } from "@t3tools/contracts";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import * as Schema from "effect/Schema";

import { isPathWithinRoot } from "./claudeSafetyFloor.ts";
import { resolveReviewCheckProvenance, type WorkflowStepAuditRecord } from "./workflowStepAudit.ts";

const decodeReviewCard = Schema.decodeUnknownSync(WorkflowReviewCardData);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Decodes `request.data.review` when present, returning `null` for non-review asks. */
export function extractReviewCardData(request: unknown): WorkflowReviewCardData | null {
  if (!isPlainObject(request)) return null;
  const data = request["data"];
  if (!isPlainObject(data) || !Object.prototype.hasOwnProperty.call(data, "review")) return null;
  if (data["review"] === undefined) return null;
  return decodeReviewCard(data["review"]);
}

/** Fail-closed: any choice without explicit `approves: false` counts as approving. */
export function isApprovingChoice(request: unknown, choice: string): boolean {
  if (!isPlainObject(request)) return true;
  const details = request["choiceDetails"];
  if (!Array.isArray(details)) return true;
  const match = details.find((entry) => isPlainObject(entry) && entry["value"] === choice);
  return !(isPlainObject(match) && match["approves"] === false);
}

const tryRealpath = (filePath: string): string | null => {
  try {
    return NodeFS.realpathSync.native(filePath);
  } catch {
    return null;
  }
};

/**
 * Deterministic SHA-256 digest covering all safe `items[].path` and `pinnedInputs[].path` files
 * inside `review.projectRoot`. Escaped symlinks and missing files hash distinct sentinels so any
 * appearance, deletion, or edit changes the digest.
 */
export function computeReviewRevisionHash(review: WorkflowReviewCardData): string {
  const hash = NodeCrypto.createHash("sha256");
  const rootRaw = review.projectRoot.trim();
  const realRoot = rootRaw ? tryRealpath(rootRaw) : null;
  const paths = [
    ...new Set([
      ...review.items.map((item) => item.path),
      ...(review.pinnedInputs ?? []).map((input) => input.path),
    ]),
  ]
    .filter((candidate) => isSafeRelativeSourcePath(candidate))
    .toSorted();

  hash.update(JSON.stringify(["review-v1", realRoot === null ? "missing-root" : "ok"]));
  for (const relPath of paths) {
    if (realRoot === null) {
      hash.update(JSON.stringify([relPath, "missing"]));
      continue;
    }
    const candidate = NodePath.resolve(realRoot, relPath);
    const realTarget = tryRealpath(candidate);
    if (realTarget === null) {
      hash.update(JSON.stringify([relPath, "missing"]));
      continue;
    }
    if (!isPathWithinRoot(realTarget, realRoot)) {
      hash.update(JSON.stringify([relPath, "escaped"]));
      continue;
    }
    try {
      const stat = NodeFS.statSync(realTarget);
      if (!stat.isFile()) {
        hash.update(JSON.stringify([relPath, "non-file"]));
        continue;
      }
      const fileDigest = NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(realTarget))
        .digest("hex");
      hash.update(JSON.stringify([relPath, "file", fileDigest]));
    } catch {
      hash.update(JSON.stringify([relPath, "unreadable"]));
    }
  }
  return hash.digest("hex");
}

/** Stamps non-spoofable provenance and status onto every check in a review card. */
export function stampReviewProvenance(
  review: WorkflowReviewCardData,
  audits: ReadonlyArray<WorkflowStepAuditRecord>,
): WorkflowReviewCardData {
  if (review.checks === undefined) return review;
  return {
    ...review,
    checks: review.checks.map((entry) => ({
      ...entry,
      ...resolveReviewCheckProvenance(entry, audits, review.producerSteps),
    })),
  };
}
