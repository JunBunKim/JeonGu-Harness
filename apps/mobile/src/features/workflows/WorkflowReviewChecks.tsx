import type { ParsedWorkflowReviewCheck } from "@t3tools/client-runtime/workflows";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";

const STATUS = {
  pass: { word: msg("Pass"), className: "text-adaptive-emerald-700-300" },
  warn: { word: msg("Warn"), className: "text-warning-foreground" },
  fail: { word: msg("Fail"), className: "text-danger-foreground" },
} as const;

const PROVENANCE = {
  cli: msg("CLI"),
  blind_critic: msg("Cross-family critic"),
  self_claim: msg("Self-reported"),
} as const;

const ENFORCEMENT = {
  host_enforced: msg("Host-enforced read-only"),
  detect_and_stop: msg("Detect-and-stop (after the fact)"),
  advisory: msg("Advisory"),
  unsupported: msg("Unsupported / refused"),
  unknown: msg("Enforcement unknown"),
} as const;

/** Which draft the check read. Only the one under review, by hash, counts as current. */
function coverageText(
  check: ParsedWorkflowReviewCheck,
  revisionHash: string | null,
  resolve: MessageResolver,
) {
  const { checkedRevisionHash: checked, coverage } = check;
  if (checked === undefined || revisionHash === null) return resolve(msg("Coverage unknown"));
  if (checked === revisionHash && coverage === "current") return resolve(msg("Checked this draft"));
  return checked !== revisionHash && coverage === "earlier_version"
    ? resolve(msg("Checked an earlier version"))
    : resolve(msg("Coverage unknown"));
}

/** What was checked before a review was asked for, who says so, and which draft they read. */
export function WorkflowReviewChecks(props: {
  readonly checks: ReadonlyArray<ParsedWorkflowReviewCheck>;
  readonly revisionHash: string | null;
}) {
  const m = useMessages();
  if (props.checks.length === 0) return null;
  return (
    <View className="gap-2 py-1">
      <Text className="font-t3-medium text-sm text-foreground">{m(msg("Checks"))}</Text>
      {props.checks.map((check, index) => {
        const status = STATUS[check.status];
        const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
        const evidence = [
          m(PROVENANCE[check.provenance]),
          tier && m(ENFORCEMENT[tier]),
          check.freshThread === true && m(msg("Fresh thread")),
          coverageText(check, props.revisionHash, m),
        ];
        return (
          <View
            key={`${check.label}:${check.stepName ?? index}`}
            className="gap-0.5 rounded-xl bg-card px-3 py-2"
          >
            <Text className="text-sm text-foreground">
              <Text className={`font-t3-bold ${status.className}`}>{m(status.word)}</Text>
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
