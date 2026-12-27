import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  proposalGateStatus,
  proposalWhereItWorks,
  resolveProposalCardDisplay,
  submitProposalAnswer,
  type ProposalGateTone,
} from "@t3tools/client-runtime/proposal-card";
import { splitProposalSummary } from "@t3tools/client-runtime/proposal-summary";
import { CommandId, MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProposalCard,
} from "@t3tools/contracts/orchestrationV2";
import type { ProposalCardAnswerInput } from "@t3tools/contracts/proposalCard";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAppForeground } from "../../lib/appState";
import { uuidv4 } from "../../lib/uuid";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import type { RenderReasoning } from "./thread-work-log";

const TONE_CLASS_NAMES: Record<ProposalGateTone, string> = {
  success: "text-adaptive-emerald-700-300",
  warning: "text-warning-foreground",
  error: "text-danger-foreground",
  info: "text-adaptive-sky-600-400",
  outline: "text-foreground-muted",
};

/** `note` is the open "Request changes" note, or null while it is closed. */
const IDLE = { submitting: false, error: null as string | null, note: null as string | null };

// The feed unmounts rows scrolled out of range, which must not drop a typed note or a sent press.
const answerStateAtom = Atom.family((_cardKey: string) => Atom.make(IDLE).pipe(Atom.keepAlive));

interface ProposalCardProps {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly card: OrchestrationV2ProposalCard;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly onToggleRow: (rowId: string) => void;
  readonly formatTime: (iso: string) => string;
  readonly renderMarkdown: RenderReasoning;
}

export function ProposalCard(props: Omit<ProposalCardProps, "card">) {
  const { item } = props.projectedItem;
  if (item.type !== "system_notice" || item.proposalCard === undefined) return null;
  return <ProposalCardContent {...props} card={item.proposalCard} />;
}

function ProposalCardContent(props: ProposalCardProps) {
  const { card, environmentId } = props;
  const { threadId, id: turnItemId } = props.projectedItem.item;
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const answer = useAtomCommand(serverEnvironment.answerProposalCard, { reportFailure: false });
  const refresh = useAtomCommand(serverEnvironment.refreshProposalCard, { reportFailure: false });
  const isConnected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const canOperate = useAtomValue(
    serverEnvironment.answerProposalCard.permissionAtom(environmentId),
  );
  const isInherited = props.projectedItem.visibility === "inherited";
  const display = resolveProposalCardDisplay(
    {
      card,
      isInherited,
      serverSupportsTypedReplies: useAtomValue(
        serverEnvironment.configValueAtom(environmentId),
        (config) => config?.proposalTypedReplies === true,
      ),
      isConnected,
      canOperate,
      formatTime: props.formatTime,
    },
    m,
  );
  const stateAtom = answerStateAtom(`${environmentId}:${turnItemId}`);
  const { submitting, error, note } = useAtomValue(stateAtom);
  const setState = (next: Partial<typeof IDLE>) =>
    registry.set(stateAtom, { ...registry.get(stateAtom), ...next });

  const focused = useIsFocused();
  const foreground = useAppForeground();
  const polling = display.shouldPollRefresh && focused && foreground;
  const tick = useEffectEvent(
    () => void refresh({ environmentId, input: { threadId, turnItemId } }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polling timer that runs while a visible card's review is running
  useEffect(() => {
    if (!polling) return;
    tick();
    const timer = setInterval(tick, 5_000);
    return () => clearInterval(timer);
  }, [polling]);

  const reset = () => registry.set(stateAtom, IDLE);

  const ready = isConnected && canOperate && !isInherited && !submitting;
  const send = async (reply: ProposalCardAnswerInput["answer"]) => {
    // Two taps can land before a render, so the guard reads the stored state.
    if (!ready || registry.get(stateAtom).submitting) return;
    setState({ submitting: true, error: null });
    const failure = await submitProposalAnswer({
      answer: display.showActions
        ? () =>
            answer({
              environmentId,
              input: { threadId, turnItemId, answer: reply, commandId: CommandId.make(uuidv4()) },
            })
        : null,
      note: reply === "request_changes" ? note : null,
      sendNote: (text) =>
        enqueueThreadOutboxMessage({
          environmentId,
          threadId,
          messageId: MessageId.make(uuidv4()),
          commandId: CommandId.make(uuidv4()),
          text,
          attachments: [],
          dispatchMode: "queue",
          createdAt: new Date().toISOString(),
        }),
      resolve: m,
    });
    if (failure === null) reset();
    else setState({ submitting: false, error: failure });
  };
  const press = (reply: ProposalCardAnswerInput["answer"]) => () => void send(reply);

  const noteEditor =
    note === null ? null : (
      <View className="gap-2">
        <TextInput
          multiline
          accessibilityLabel={m(msg("What should change?"))}
          placeholder={m(msg("What should change?"))}
          className="max-h-40"
          value={note}
          onChangeText={(next) => setState({ note: next })}
          editable={!submitting}
        />
        <Button
          label={m(msg("Send"))}
          tone="primary"
          disabled={!ready}
          onPress={press("request_changes")}
        />
        <Button label={m(msg("Cancel"))} tone="text" disabled={submitting} onPress={reset} />
      </View>
    );

  if (display.answered !== null) {
    const rowId = `proposal:${turnItemId}`;
    const open = props.expandedRows[rowId] ?? false;
    return (
      <View className="mb-3 gap-2 px-1">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => props.onToggleRow(rowId)}
          className="min-h-9 flex-row items-center gap-2"
        >
          <SymbolView
            name={card.decision === "approved" ? "checkmark" : "minus"}
            size={13}
            tintColorClassName="accent-icon-muted"
          />
          <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
            {display.answered} · {card.title}
          </Text>
        </Pressable>
        {open ? <ProposalDetails {...props} /> : null}
        {/* The card was answered elsewhere, or before the connection dropped. */}
        {isInherited || submitting || !note?.trim() ? null : (
          <>
            <Text className="font-sans text-xs text-foreground-muted">
              {m(msg("Your note was not sent."))}
            </Text>
            {noteEditor}
          </>
        )}
      </View>
    );
  }

  const hint = display.disabledReason ?? display.approveLockReason;
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <Text accessibilityRole="header" className="font-t3-bold text-base text-foreground">
        {card.title}
      </Text>
      <ProposalDetails {...props} />
      {error === null ? null : (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {hint === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{hint}</Text>
      )}
      {!display.showActions
        ? null
        : (noteEditor ?? (
            <>
              <Button
                label={m(msg("Approve"))}
                tone="primary"
                fullWidth
                disabled={!ready || !display.canApprove}
                onPress={press("approve")}
              />
              <Button
                label={m(msg("Request changes"))}
                fullWidth
                disabled={!ready}
                onPress={() => setState({ note: "", error: null })}
              />
              {display.showClose ? (
                <Button
                  label={m(msg("Close"))}
                  tone="text"
                  fullWidth
                  disabled={!ready}
                  onPress={press("close")}
                />
              ) : null}
            </>
          ))}
    </View>
  );
}

/** Review status, links, "Where it works", the Summary, and the rest behind its own toggle. */
function ProposalDetails(props: ProposalCardProps) {
  const { card, environmentId, renderMarkdown } = props;
  const m = useMessages();
  const review = proposalGateStatus(card.gate, m);
  const where = proposalWhereItWorks(card.gate, m);
  const split = splitProposalSummary(card.body);
  const rest = split?.rest ?? card.body;
  const rowId = `proposal-full:${props.projectedItem.item.id}`;
  const open = props.expandedRows[rowId] ?? false;
  return (
    <>
      <View className="gap-1">
        <View className="self-start rounded-full bg-subtle-strong px-2.5 py-1">
          <Text className={`font-t3-medium text-xs ${TONE_CLASS_NAMES[review.tone]}`}>
            {review.label}
          </Text>
        </View>
        {card.gate.reviewThreadIds.length > 0
          ? renderMarkdown(
              card.gate.reviewThreadIds
                .map((id) => formatThreadLink({ environmentId, threadId: ThreadId.make(id) }))
                .join(" "),
            )
          : null}
      </View>
      {where === null ? null : (
        <View className="gap-0.5">
          <Text className="font-t3-medium text-sm text-foreground">{where.label}</Text>
          {where.status === "missing" ? null : (
            <>
              <Text className="font-sans text-sm text-foreground">{where.summary}</Text>
              <Text className="font-sans text-xs text-foreground-muted">{where.reviewer}</Text>
            </>
          )}
        </View>
      )}
      {split === null ? null : renderMarkdown(split.summary)}
      {rest.trim() === "" ? null : (
        <>
          <Button
            label={open ? m(msg("Hide full proposal")) : m(msg("Show full proposal"))}
            tone="text"
            size="compact"
            onPress={() => props.onToggleRow(rowId)}
          />
          {open ? renderMarkdown(rest) : null}
        </>
      )}
    </>
  );
}
