import {
  parseWorkflowReviewCardData,
  type ParsedWorkflowReviewCardData,
  type ParsedWorkflowReviewCheck,
  type ParsedWorkflowReviewItem,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowOpenQuestion } from "@t3tools/contracts/workflow";
import { normalizeProjectPathForDispatch } from "@t3tools/shared/path";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

export {
  parseWorkflowReviewCardData as parseReviewCardData,
  type ParsedWorkflowReviewCardData as ReviewCardData,
  type ParsedWorkflowReviewCheck as ReviewCardCheck,
  type ParsedWorkflowReviewItem as ReviewCardItem,
};

export interface ActiveReviewPanelTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly questionKey: string;
}

export const activeReviewPanelTargetAtom = Atom.make<ActiveReviewPanelTarget | null>(null).pipe(
  Atom.keepAlive,
);

/** A check picked for Revise outside Needs You, for the list to add to that review's note. */
export interface ReviewReviseRequest {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowOpenQuestion;
  readonly check: Pick<ParsedWorkflowReviewCheck, "label" | "detail" | "targetItemId">;
  readonly items: ReadonlyArray<Pick<ParsedWorkflowReviewItem, "id" | "label">>;
}

export const reviewReviseRequestAtom = Atom.make<ReviewReviseRequest | null>(null).pipe(
  Atom.keepAlive,
);

export const reviewItemByPanelPathAtom = Atom.make<
  Readonly<Record<string, Readonly<Record<string, string | null>>>>
>({}).pipe(Atom.keepAlive);

export const REVIEW_ITEM_STATUS_LABEL = {
  changed: msg({ context: "review file status since the last review" })`changed`,
  unchanged: msg({ context: "review file status since the last review" })`unchanged`,
  flagged: msg({ context: "review file status since the last review" })`flagged`,
} as const;

export const REVIEW_CHECK_STATUS_LABEL = {
  pass: msg({ context: "result of a check" })`pass`,
  fail: msg({ context: "result of a check" })`fail`,
  warn: msg({ context: "result of a check" })`warn`,
} as const;

export const REVIEW_PROVENANCE_META = {
  cli: { label: msg("CLI"), variant: "info" },
  blind_critic: { label: msg("Cross-family critic"), variant: "info" },
  self_claim: { label: msg("Self-reported"), variant: "warning" },
} as const;

export const REVIEW_ENFORCEMENT_LABEL = {
  host_enforced: msg("Host-enforced read-only"),
  detect_and_stop: msg("Detect-and-stop (after the fact)"),
  advisory: msg("Advisory"),
  unsupported: msg("Unsupported / refused"),
  unknown: msg("Enforcement unknown"),
};

export const REVIEW_COVERAGE_META = {
  current: { label: msg("Current"), variant: "success" },
  earlier_version: { label: msg("Earlier version"), variant: "warning" },
  unknown: { label: msg("Coverage unknown"), variant: "secondary" },
} as const;

export function effectiveReviewCoverage(
  check: Pick<ParsedWorkflowReviewCheck, "coverage" | "checkedRevisionHash">,
  revisionHash: string | null,
  coverageInvalidated: boolean,
) {
  if (check.checkedRevisionHash === undefined || revisionHash === null) return "unknown";
  if (check.checkedRevisionHash !== revisionHash)
    return check.coverage === "earlier_version" ? "earlier_version" : "unknown";
  return check.coverage === "current" && !coverageInvalidated ? "current" : "unknown";
}

export function resolveSafeReviewFile(
  projectRoot: string,
  relativePath: string,
): { readonly cwd: string; readonly relativePath: string } | null {
  const cwd = normalizeProjectPathForDispatch(projectRoot);
  if (cwd === "" || !isSafeRelativeSourcePath(relativePath)) return null;
  return { cwd, relativePath: relativePath.replaceAll("\\", "/") };
}

export function pickDefaultTagItem(
  items: ReadonlyArray<ParsedWorkflowReviewItem>,
): ParsedWorkflowReviewItem | null {
  return items.find((item) => item.status !== "unchanged") ?? items[0] ?? null;
}

export function appendReviewItemTag(
  currentNote: string,
  item: Pick<ParsedWorkflowReviewItem, "label" | "path" | "pathSafe">,
): string {
  const ref = item.pathSafe ? item.path : "unsafe path";
  const tag = `[${item.label}] (${ref})`;
  const trimmed = currentNote.trimEnd();
  return trimmed === "" ? `${tag} ` : `${trimmed}\n${tag} `;
}

export function appendReviewCheckReviseNote(
  currentNote: string,
  check: Pick<ParsedWorkflowReviewCheck, "label" | "detail" | "targetItemId">,
  items: ReadonlyArray<Pick<ParsedWorkflowReviewItem, "id" | "label">>,
): string {
  const linked =
    check.targetItemId === undefined
      ? undefined
      : items.find((item) => item.id === check.targetItemId);
  const head = linked ? `Revise (${check.label} · ${linked.label}):` : `Revise (${check.label}):`;
  const detail = check.detail?.trim();
  const line = detail ? `${head} ${detail}` : head;
  if (currentNote.includes(line)) return currentNote;
  const trimmed = currentNote.trimEnd();
  return trimmed === "" ? line : `${trimmed}\n${line}`;
}
