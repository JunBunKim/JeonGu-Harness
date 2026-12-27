import { useAtomValue } from "@effect/atom-react";
import {
  type ProposalGateTone,
  proposalGateStatus,
  proposalWhereItWorks,
  resolveProposalCardDisplay,
} from "@t3tools/client-runtime/proposal-card";
import { splitProposalSummary } from "@t3tools/client-runtime/proposal-summary";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button, type ButtonTone } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, type Theme, useTheme } from "../../ui/theme.ts";
import { MessageMarkdown, openThreadLink } from "./MessageMarkdown.tsx";
import {
  type ProposalAnswer,
  proposalAnswerStateAtom,
  proposalRowIds,
  runProposalCardAnswer,
} from "./proposalCardState.ts";
import { Card, RequestError, RequestNote, RequestOutcome, RequestTitle } from "./RequestCards.tsx";

const OUTER = { paddingLeft: 16, paddingRight: 16, paddingBottom: 12 } as const;
const BADGE = {
  padding: 3,
  paddingLeft: 8,
  paddingRight: 8,
  borderWidth: 1,
  flexShrink: 1,
} as const;
const ROW = { flexDirection: "row", alignItems: "center", gap: 6 } as const;
const NO_REPORT = { reportFailure: false } as const;
const tint = (fg: string) => [colorWithAlpha(fg, 0.16), colorWithAlpha(fg, 0.35), fg] as const;
const badgeColors = (t: Theme, tone: ProposalGateTone) =>
  ({
    success: tint(t.done),
    info: tint(t.working),
    warning: [t.warningBackground, t.warningBorder, t.warningForeground] as const,
    error: [t.dangerBackground, t.dangerBorder, t.danger] as const,
    outline: [t.subtle, t.border, t.muted] as const,
  })[tone];

export function StatusBadge(props: { readonly tone: ProposalGateTone; readonly label: string }) {
  const [background, borderColor, color] = badgeColors(useTheme(), props.tone);
  return (
    <View layout={BADGE} style={{ background, borderColor, cornerRadius: 999 }}>
      <Text fontSize={12} fontWeight="medium" color={color}>
        {props.label}
      </Text>
    </View>
  );
}

function ReviewLink({
  id,
  threadRef,
}: {
  readonly id: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const theme = useTheme();
  const nav = useNavigation<StackNavigationProp<DetailRoutes>>();
  const ref = { environmentId: threadRef.environmentId, threadId: ThreadId.make(id) };
  const title = useAtomValue(environmentThreadShells.threadShellAtom(ref), (s) => s?.title);
  return (
    <Pressable
      layout={{ ...ROW, gap: 4, padding: 2 }}
      onPress={() => openThreadLink(nav, threadRef, ref)}
    >
      <Icon name="link" size={11} color={theme.primaryText} />
      <Text fontSize={12} color={theme.primaryText} numberOfLines={1} iosRenderer="label">
        {title?.trim() || id.slice(0, 12)}
      </Text>
    </Pressable>
  );
}

export function ProposalCard({
  projectedItem: { item, visibility },
  threadRef,
  workspaceRoot,
  expanded,
  toggleRow,
}: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly expanded: ReadonlySet<string>;
  readonly toggleRow: (rowId: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const envId = threadRef.environmentId;
  const card = item.type === "system_notice" ? item.proposalCard : undefined;
  const isInherited = visibility === "inherited";
  const phaseAtom = environmentPresentations.connectionPhaseAtom(envId);
  const permAtom = serverEnvironment.answerProposalCard.permissionAtom(envId);
  const isConnected = useAtomValue(phaseAtom) === "connected";
  const canOperate = useAtomValue(permAtom);
  const typedReplies = useAtomValue(
    serverEnvironment.configValueAtom(envId),
    (c) => c?.proposalTypedReplies === true,
  );
  const stateAtom = proposalAnswerStateAtom(envId, item.id, isInherited || !card);
  const { submitting, error } = useAtomValue(stateAtom);
  const isFocused = useIsFocused();
  const isForeground = useAppForeground();
  const display = card
    ? resolveProposalCardDisplay(
        {
          card,
          isInherited,
          serverSupportsTypedReplies: typedReplies,
          isConnected,
          canOperate,
          formatTime: formatMessageTimestamp,
        },
        m,
      )
    : null;
  const polling = Boolean(display?.shouldPollRefresh && isFocused && isForeground);
  const refresh = useEffectEvent(
    () =>
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.refreshProposalCard,
        { environmentId: envId, input: { threadId: item.threadId, turnItemId: item.id } },
        NO_REPORT,
      ),
  );
  useEffect(() => {
    if (!polling) return;
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [polling]);

  if (!card || !display) return null;

  const [cardRowId, bodyRowId] = proposalRowIds(item.id);
  const bodyOpen = expanded.has(bodyRowId);
  const gate = proposalGateStatus(card.gate, m);
  const where = proposalWhereItWorks(card.gate, m);
  const split = splitProposalSummary(card.body);
  const rest = split?.rest ?? card.body;
  const md = (text: string) => (
    <MessageMarkdown threadRef={threadRef} workspaceRoot={workspaceRoot} text={text} />
  );
  const submit = (reply: ProposalAnswer, canReply: boolean) =>
    void runProposalCardAnswer(
      appAtomRegistry,
      stateAtom,
      canReply && appAtomRegistry.get(phaseAtom) === "connected" && appAtomRegistry.get(permAtom),
      (commandId) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.answerProposalCard,
          {
            environmentId: envId,
            input: { threadId: item.threadId, turnItemId: item.id, answer: reply, commandId },
          },
          NO_REPORT,
        ),
      randomUUID,
      mNow,
    );
  const btn = (reply: ProposalAnswer, label: string, tone: ButtonTone, canReply: boolean) => (
    <Button
      label={label}
      tone={tone}
      fullWidth
      disabled={submitting || !canReply}
      onPress={() => submit(reply, canReply)}
    />
  );
  const details = (
    <>
      <View layout={{ ...ROW, flexWrap: "wrap", gap: 8 }}>
        <StatusBadge tone={gate.tone} label={gate.label} />
        {card.gate.reviewThreadIds.map((id) => (
          <ReviewLink key={id} id={id} threadRef={threadRef} />
        ))}
      </View>
      {where === null ? null : where.status === "missing" ? (
        <RequestNote>{where.label}</RequestNote>
      ) : (
        <View layout={{ gap: 2 }}>
          <Text fontSize={13} fontWeight="bold" color={theme.foreground}>
            {where.label}
          </Text>
          <Text fontSize={13} lineHeight={19} color={theme.secondary}>
            {where.summary}
          </Text>
          <RequestNote>{where.reviewer}</RequestNote>
        </View>
      )}
      {split ? md(split.summary) : null}
      {rest.trim() === "" ? null : (
        <View layout={{ gap: 8 }}>
          <Pressable onPress={() => toggleRow(bodyRowId)} layout={{ ...ROW, minHeight: 36 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
              {bodyOpen ? m(msg("Hide full proposal")) : m(msg("Show full proposal"))}
            </Text>
            <Icon
              name={bodyOpen ? "chevron.up" : "chevron.down"}
              size={11}
              color={theme.primaryText}
            />
          </Pressable>
          {bodyOpen ? md(rest) : null}
        </View>
      )}
    </>
  );
  const note = display.disabledReason ?? display.approveLockReason;
  return (
    <View layout={OUTER}>
      {display.answered !== null ? (
        <View layout={{ gap: 8 }}>
          <RequestOutcome
            icon={card.decision === "approved" ? "checkmark" : "minus"}
            label={`${display.answered} · ${card.title}`}
            onPress={() => toggleRow(cardRowId)}
          />
          {expanded.has(cardRowId) ? <Card>{details}</Card> : null}
        </View>
      ) : (
        <Card>
          <RequestTitle title={card.title} />
          {details}
          {error ? <RequestError message={error} /> : null}
          {note ? <RequestNote>{note}</RequestNote> : null}
          {display.showActions ? (
            <View layout={{ gap: 8 }}>
              {btn("approve", m(msg("Approve")), "primary", display.canApprove)}
              {btn(
                "request_changes",
                m(msg("Request changes")),
                "secondary",
                display.canRequestChanges,
              )}
              {display.showClose ? btn("close", m(msg("Close")), "text", display.canClose) : null}
            </View>
          ) : null}
        </Card>
      )}
    </View>
  );
}
