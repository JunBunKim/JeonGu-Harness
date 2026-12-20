import {
  parseWorkflowReviewCardData,
  type ParsedWorkflowReviewCardData,
  type ParsedWorkflowReviewCheck,
  type ParsedWorkflowReviewItem,
} from "@t3tools/client-runtime/workflows";
import { type EnvironmentId } from "@t3tools/contracts";
import { normalizeProjectPathForDispatch } from "@t3tools/shared/path";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import { Atom } from "effect/reactivity";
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

export const reviewItemByPanelPathAtom = Atom.make<
  Readonly<Record<string, Readonly<Record<string, string | null>>>>
>({}).pipe(Atom.keepAlive);

export const REVIEW_PROVENANCE_META = {
  cli: { label: msg("CLI verified"), variant: "success" },
  blind_critic: { label: msg("Blind critic"), variant: "info" },
  self_claim: { label: msg("Self-reported"), variant: "warning" },
} as const;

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
