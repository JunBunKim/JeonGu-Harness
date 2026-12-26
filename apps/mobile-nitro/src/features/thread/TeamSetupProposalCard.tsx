import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { buildTeamSetupProposalView } from "@t3tools/client-runtime/team-setup-proposal";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { StatusBadge } from "./ProposalCard.tsx";
import { proposalAnswerStateAtom } from "./proposalCardState.ts";
import { Card, RequestError, RequestNote, RequestTitle } from "./RequestCards.tsx";
import { answerTeamSetupProposal } from "./teamSetupProposalState.ts";

type Action = WorkflowAnswerTeamSetupProposalInput["action"];

const STATUS_TONE = {
  pending: "info",
  accepted: "success",
  declined: "outline",
  superseded: "outline",
} as const;
const TIER_TONE = { strong: "success", caution: "info", warning: "warning" } as const;

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground}>
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

function Line(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={13} lineHeight={19} color={theme.secondary} numberOfLines={0}>
      {props.children}
    </Text>
  );
}

/** A team an agent proposed in a setup chat. Accepting saves it, so every change is spelled out. */
export function TeamSetupProposalCard(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly threadRef: ScopedThreadRef;
}) {
  const { item } = props.projectedItem;
  const proposal = item.type === "system_notice" ? item.teamSetupProposal : undefined;
  return proposal === undefined ? null : (
    <ProposalContent itemId={item.id} proposal={proposal} threadRef={props.threadRef} />
  );
}

function ProposalContent(props: {
  readonly itemId: OrchestrationV2ProjectedTurnItem["item"]["id"];
  readonly proposal: TeamSetupProposal;
  readonly threadRef: ScopedThreadRef;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { proposal } = props;
  const { environmentId, threadId } = props.threadRef;
  const phaseAtom = environmentPresentations.connectionPhaseAtom(environmentId);
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const command = serverEnvironment.answerTeamSetupProposal;
  const permissionAtom = command.permissionAtom(environmentId);
  const viewFor = (canAccept: boolean, botsEnabled: boolean, resolve = m) =>
    buildTeamSetupProposalView(proposal, {
      currentThreadId: threadId,
      canAccept,
      botsEnabled,
      resolve,
    });
  const isConnected = useAtomValue(phaseAtom) === "connected";
  const view = viewFor(
    useAtomValue(permissionAtom),
    useAtomValue(configAtom, (config) => config?.settings.botsEnabled === true),
  );
  const stateAtom = proposalAnswerStateAtom(environmentId, props.itemId, view.isInherited);
  const { submitting, error } = useAtomValue(stateAtom);
  const pending = proposal.status === "pending";
  // Access is unknown while disconnected, so the connection is named first.
  const notes =
    pending && !view.isInherited && !isConnected
      ? [m(msg("Reconnect to answer."))]
      : [...new Set([view.acceptDisabledReason, view.declineDisabledReason])];

  const answer = (action: Action) =>
    void answerTeamSetupProposal({
      registry: appAtomRegistry,
      stateAtom,
      proposal,
      action,
      view: viewFor(
        appAtomRegistry.get(permissionAtom),
        appAtomRegistry.get(configAtom)?.settings.botsEnabled === true,
        mNow,
      ),
      isConnected: appAtomRegistry.get(phaseAtom) === "connected",
      send: (input) =>
        runAtomCommand(
          appAtomRegistry,
          command,
          { environmentId, input },
          { reportFailure: false },
        ),
      resolve: mNow,
    });

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
      <Card>
        <RequestTitle title={m(msg("Bot team proposal"))} />
        <View layout={{ flexDirection: "row", flexWrap: "wrap" }}>
          <StatusBadge tone={STATUS_TONE[proposal.status]} label={view.statusLabel} />
        </View>
        <Text fontSize={14} lineHeight={20} color={theme.foreground} numberOfLines={0}>
          {proposal.summary}
        </Text>
        {view.directDraftWarning === null ? null : (
          <View
            layout={{ flexDirection: "row", gap: 8, padding: 12, borderWidth: 1 }}
            style={{
              background: theme.warningBackground,
              borderColor: theme.warningBorder,
              cornerRadius: 12,
            }}
          >
            <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
            <Text
              fontSize={14}
              lineHeight={20}
              fontWeight="medium"
              color={theme.warningForeground}
              numberOfLines={0}
              layout={{ flex: 1 }}
            >
              {view.directDraftWarning}
            </Text>
          </View>
        )}
        <Section title={m(msg("What accepting changes"))}>
          {view.changes.map((change) => (
            <Line key={change}>{change}</Line>
          ))}
        </Section>
        {view.enforcementBadges.length === 0 ? null : (
          <Section title={m(msg("How write limits are enforced"))}>
            {view.enforcementBadges.map((badge, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a maker can be named "reviewer" too
              <View key={`${badge.botId}:${index}`} layout={{ gap: 4 }}>
                <View
                  layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="medium"
                    color={theme.foreground}
                    layout={{ flexShrink: 1 }}
                  >
                    {badge.name}
                  </Text>
                  <StatusBadge tone={TIER_TONE[badge.tone]} label={badge.label} />
                </View>
                <RequestNote>{badge.detail}</RequestNote>
              </View>
            ))}
          </Section>
        )}
        <Section title={m(msg("Check"))}>
          <Line>{m(msg`Runs: ${{ mode: view.checkModeLabel }}`)}</Line>
          {view.checkFiles.map(({ path, shortHash }) => (
            <Line key={path}>{`${path} · ${shortHash}`}</Line>
          ))}
        </Section>
        {pending ? <RequestError message={error} /> : null}
        {notes.map((note) => (note === null ? null : <RequestNote key={note}>{note}</RequestNote>))}
        <View layout={{ gap: 8 }}>
          <Button
            label={m(msg("Accept & Save"))}
            tone="primary"
            fullWidth
            disabled={submitting || !isConnected || view.acceptDisabledReason !== null}
            onPress={() => answer("accept")}
          />
          <Button
            label={m(msg("Decline"))}
            fullWidth
            disabled={submitting || !isConnected || view.declineDisabledReason !== null}
            onPress={() => answer("decline")}
          />
        </View>
      </Card>
    </View>
  );
}
