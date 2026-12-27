import type { ParsedWorkflowReviewCheck } from "@t3tools/client-runtime/workflows";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { reviewCoverageNote } from "./reviewChecks.logic.ts";

const STATUS_WORD = { pass: msg("PASS"), warn: msg("WARN"), fail: msg("FAIL") } as const;
const PROVENANCE = {
  cli: null,
  blind_critic: msg("From an independent reviewer"),
  self_claim: msg("Reported by the agent itself, not checked"),
} as const;

/** What was checked before a review was asked for, each result in full. */
export function WorkflowReviewChecks(props: {
  readonly checks: ReadonlyArray<ParsedWorkflowReviewCheck>;
  /** The version being reviewed. A check of another one says so. */
  readonly revisionHash: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  if (props.checks.length === 0) return null;
  const statusColor = {
    pass: theme.done,
    warn: theme.warningForeground,
    fail: theme.danger,
  };
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
        {m(msg("Checks"))}
      </Text>
      {props.checks.map((check, index) => {
        const provenance = PROVENANCE[check.provenance];
        const notes = [
          provenance === null ? null : m(provenance),
          reviewCoverageNote(check, props.revisionHash, m),
        ].filter((note) => note !== null);
        return (
          <View
            // oxlint-disable-next-line react/no-array-index-key -- two checks can share every other field
            key={`${check.stepName ?? ""}:${check.provenance}:${check.label}:${index}`}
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
                {m(STATUS_WORD[check.status])}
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
