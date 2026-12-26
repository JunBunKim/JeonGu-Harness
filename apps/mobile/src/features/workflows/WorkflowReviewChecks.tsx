/* oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */
import type { ParsedWorkflowReviewCheck } from "@t3tools/client-runtime/workflows";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

const STATUS = {
  pass: { word: "Pass", className: "text-adaptive-emerald-700-300" },
  warn: { word: "Warn", className: "text-warning-foreground" },
  fail: { word: "Fail", className: "text-danger-foreground" },
} as const;

const PROVENANCE = {
  cli: "CLI",
  blind_critic: "Cross-family critic",
  self_claim: "Self-reported",
} as const;

const ENFORCEMENT = {
  host_enforced: "Host-enforced read-only",
  detect_and_stop: "Detect-and-stop (after the fact)",
  advisory: "Advisory",
  unsupported: "Unsupported / refused",
  unknown: "Enforcement unknown",
} as const;

/** Which draft the check read. Only the one under review, by hash, counts as current. */
function coverageText(check: ParsedWorkflowReviewCheck, revisionHash: string | null) {
  const { checkedRevisionHash: checked, coverage } = check;
  if (checked === undefined || revisionHash === null) return "Coverage unknown";
  if (checked === revisionHash && coverage === "current") return "Checked this draft";
  return checked !== revisionHash && coverage === "earlier_version"
    ? "Checked an earlier version"
    : "Coverage unknown";
}

/** What was checked before a review was asked for, who says so, and which draft they read. */
export function WorkflowReviewChecks(props: {
  readonly checks: ReadonlyArray<ParsedWorkflowReviewCheck>;
  readonly revisionHash: string | null;
}) {
  if (props.checks.length === 0) return null;
  return (
    <View className="gap-2 py-1">
      <Text className="font-t3-medium text-sm text-foreground">Checks</Text>
      {props.checks.map((check, index) => {
        const status = STATUS[check.status];
        const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
        const evidence = [
          PROVENANCE[check.provenance],
          tier && ENFORCEMENT[tier],
          check.freshThread === true && "Fresh thread",
          coverageText(check, props.revisionHash),
        ];
        return (
          <View
            key={`${check.label}:${check.stepName ?? index}`}
            className="gap-0.5 rounded-xl bg-card px-3 py-2"
          >
            <Text className="text-sm text-foreground">
              <Text className={`font-t3-bold ${status.className}`}>{status.word}</Text>
              {`  ${check.label}`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {evidence.filter(Boolean).join(" · ")}
            </Text>
            {!check.detail ? null : (
              <Text selectable className="text-xs text-foreground-secondary">
                {check.detail}
              </Text>
            )}
          </View>
        );
      })}
    </View>
  );
}
