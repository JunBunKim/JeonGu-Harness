/* oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */
import type { ParsedWorkflowReviewCheck } from "@t3tools/client-runtime/workflows";
import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

const STATUS_WORD = { pass: "PASS", warn: "WARN", fail: "FAIL" } as const;
const PROVENANCE = {
  cli: null,
  blind_critic: "From an independent reviewer",
  self_claim: "Reported by the agent itself, not checked",
} as const;

/** What was checked before a review was asked for, each result in full. */
export function WorkflowReviewChecks(props: {
  readonly checks: ReadonlyArray<ParsedWorkflowReviewCheck>;
  /** The version being reviewed. A check of another one says so. */
  readonly revisionHash: string | null;
}) {
  const theme = useTheme();
  if (props.checks.length === 0) return null;
  const statusColor = {
    pass: theme.done,
    warn: theme.warningForeground,
    fail: theme.danger,
  };
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
        Checks
      </Text>
      {props.checks.map((check) => {
        const { checkedRevisionHash: checked } = check;
        const earlier =
          check.coverage === "earlier_version" ||
          (checked !== undefined && props.revisionHash !== null && checked !== props.revisionHash);
        const notes = [
          PROVENANCE[check.provenance],
          earlier ? "Checked an earlier version of this draft" : null,
        ].filter((note) => note !== null);
        return (
          <View
            key={`${check.stepName ?? ""}:${check.provenance}:${check.label}`}
            layout={{ gap: 4, padding: 10 }}
            style={{ background: theme.card, cornerRadius: 10 }}
          >
            <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <Text
                fontSize={12}
                lineHeight={18}
                fontWeight="bold"
                color={statusColor[check.status]}
              >
                {STATUS_WORD[check.status]}
              </Text>
              <Text
                fontSize={14}
                lineHeight={18}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={0}
                layout={{ flex: 1 }}
              >
                {check.label}
              </Text>
            </View>
            {check.detail?.trim() ? (
              <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
                {check.detail}
              </Text>
            ) : null}
            {notes.map((note) => (
              <Text key={note} fontSize={12} color={theme.muted} numberOfLines={0}>
                {note}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}
