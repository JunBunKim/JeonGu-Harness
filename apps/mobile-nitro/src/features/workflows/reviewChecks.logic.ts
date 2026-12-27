import type { ParsedWorkflowReviewCheck } from "@t3tools/client-runtime/workflows";
import { mSource, msg, type M } from "gt-i18n";

/** What to warn about the version a check covered. Null only once it is confirmed current. */
export function reviewCoverageNote(
  check: Pick<ParsedWorkflowReviewCheck, "coverage" | "checkedRevisionHash" | "provenance">,
  revisionHash: string | null,
  resolve: M = mSource,
): string | null {
  const checked = check.checkedRevisionHash;
  const known = checked !== undefined && revisionHash !== null;
  if (known && checked !== revisionHash && check.coverage === "earlier_version")
    return resolve(msg("Checked an earlier version of this draft"));
  if (known && checked === revisionHash && check.coverage === "current") return null;
  // A self-reported check already says that nothing verified it.
  return check.provenance === "self_claim"
    ? null
    : resolve(msg("Could not confirm which version of this draft was checked"));
}
