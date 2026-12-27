import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { TeamSetupProposalView } from "@t3tools/client-runtime/team-setup-proposal";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { TeamSetupProposal } from "@t3tools/contracts/workflow";
import { msg, useMessages } from "gt-react-native";
import { useContext, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  sendTeamSetupAnswer,
  teamSetupAnswerAtom,
  teamSetupCardView,
  type TeamSetupAction,
} from "./teamSetupAnswer";

const TONE_CLASS_NAMES: Record<TeamSetupProposalView["enforcementBadges"][number]["tone"], string> =
  {
    strong: "text-adaptive-emerald-700-300",
    caution: "text-adaptive-sky-600-400",
    warning: "text-warning-foreground",
  };

interface TeamSetupProposalCardProps {
  readonly environmentId: EnvironmentId;
  /** The chat on screen, which for a fork is not the one that can answer. */
  readonly threadId: ThreadId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}

export function TeamSetupProposalCard(props: TeamSetupProposalCardProps) {
  const { item } = props.projectedItem;
  if (item.type !== "system_notice" || item.teamSetupProposal === undefined) return null;
  return <TeamSetupProposalContent {...props} proposal={item.teamSetupProposal} />;
}

function TeamSetupProposalContent(
  props: TeamSetupProposalCardProps & { readonly proposal: TeamSetupProposal },
) {
  const { environmentId, proposal } = props;
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const answer = useAtomCommand(serverEnvironment.answerTeamSetupProposal, {
    reportFailure: false,
  });
  const isConnected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const canAccept = useAtomValue(
    serverEnvironment.answerTeamSetupProposal.permissionAtom(environmentId),
  );
  const botsEnabled = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.settings.botsEnabled === true,
  );
  const state = useAtomValue(teamSetupAnswerAtom(environmentId, proposal));
  const { sending } = state;
  const view = teamSetupCardView(proposal, state, {
    currentThreadId: props.threadId,
    canAccept,
    botsEnabled,
    isConnected,
    resolve: m,
  });
  const send = (action: TeamSetupAction) => () =>
    void sendTeamSetupAnswer(
      registry,
      environmentId,
      proposal,
      action,
      (input) => answer({ environmentId, input }),
      m,
    );

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text accessibilityRole="header" className="font-t3-bold text-base text-foreground">
          {m(msg("Bot team proposal"))}
        </Text>
        <View className="self-start rounded-full bg-subtle-strong px-2.5 py-1">
          <Text className="font-t3-medium text-xs text-foreground-muted">{view.statusLabel}</Text>
        </View>
      </View>
      <Text selectable className="font-sans text-sm text-foreground">
        {proposal.summary}
      </Text>
      {view.directDraftWarning === null ? null : (
        <View
          accessibilityRole="alert"
          className="gap-1 rounded-2xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <Text className="font-t3-bold text-sm text-warning-foreground">
            {m(msg("This check may never look at the draft"))}
          </Text>
          <Text className="font-sans text-sm text-warning-foreground">
            {view.directDraftWarning}
          </Text>
        </View>
      )}
      <Section title={m(msg("What changes"))}>
        {view.changes.map((line) => (
          <Text key={line} selectable className="font-sans text-sm text-foreground">
            {line}
          </Text>
        ))}
      </Section>
      {view.enforcementBadges.length === 0 ? null : (
        <Section title={m(msg("How limits are enforced"))}>
          {view.enforcementBadges.map((badge, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- A maker may also be called "reviewer", and a proposal's badges never change.
            <View key={`${badge.botId}:${index}`} className="gap-0.5">
              <Text className="font-sans text-sm text-foreground">
                {badge.name}:{" "}
                <Text className={`font-t3-medium ${TONE_CLASS_NAMES[badge.tone]}`}>
                  {badge.label}
                </Text>
              </Text>
              <Text className="font-sans text-xs text-foreground-muted">{badge.detail}</Text>
            </View>
          ))}
        </Section>
      )}
      {view.checkFiles.length === 0 ? null : (
        <Section title={m(msg("Check files"))}>
          {view.checkFiles.map((file) => (
            <Text key={file.path} selectable className="font-mono text-xs text-foreground">
              {file.path} <Text className="text-foreground-muted">{file.shortHash}</Text>
            </Text>
          ))}
        </Section>
      )}
      {view.error === null ? null : (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {view.error}
        </Text>
      )}
      {view.acceptDisabledReason === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{view.acceptDisabledReason}</Text>
      )}
      <Button
        label={m(msg("Accept & Save"))}
        tone="primary"
        fullWidth
        disabled={view.acceptDisabledReason !== null || sending !== null}
        loading={sending === "accept"}
        onPress={send("accept")}
      />
      <Button
        label={m(msg("Decline"))}
        fullWidth
        disabled={view.declineDisabledReason !== null || sending !== null}
        loading={sending === "decline"}
        onPress={send("decline")}
      />
    </View>
  );
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1">
      <Text className="font-t3-medium text-sm text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}
