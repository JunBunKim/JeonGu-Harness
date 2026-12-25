import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProposalCard,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  proposalWhereItWorks,
  resolveProposalCardDisplay,
  type ProposalCardDisplay,
} from "@t3tools/client-runtime/proposal-card";
import { splitProposalSummary } from "@t3tools/client-runtime/proposal-summary";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { T, msg, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, FileCheckIcon, MinusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ProposalGateBadge, ReviewThreadLinks } from "./ReviewStatusBadge";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Proposal");
const RECORD_FAILED = msg("Could not record your answer.");

/** The accepted reviewer's reading of where the change works. For the user to weigh, never a lock. */
function WhereItWorks({ gate }: { readonly gate: OrchestrationV2ProposalCard["gate"] }) {
  const answer = proposalWhereItWorks(gate);
  if (answer === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-sm" data-proposal-where-it-works>
      {answer.status === "missing" ? (
        <p className="text-muted-foreground">{answer.label}</p>
      ) : (
        <>
          <p className="font-medium">{answer.label}</p>
          <p className="wrap-anywhere">{answer.summary}</p>
          <p className="text-xs text-muted-foreground">{answer.reviewer}</p>
        </>
      )}
    </div>
  );
}

export type ProposalAnswer = "approve" | "request_changes" | "close";

/** How often a pending `Review running` card asks the server to re-check its review. */
export const PROPOSAL_REFRESH_INTERVAL_MS = 5_000;

export interface ProposalCardViewProps {
  readonly card: OrchestrationV2ProposalCard;
  readonly threadRef: ScopedThreadRef;
  readonly display: ProposalCardDisplay;
  /** The user wrote in this thread after the card appeared, and it is still waiting. */
  readonly replyMissed: boolean;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly onAnswer: (answer: ProposalAnswer) => void;
}

/** The card itself, without the server call, so its locks can be checked on their own. */
export function ProposalCardView(props: ProposalCardViewProps) {
  const m = useMessages();
  const { card, display } = props;
  const disabled = props.submitting || !display.canRequestChanges;
  const note = display.disabledReason ?? display.approveLockReason;
  const links = (
    <ReviewThreadLinks
      environmentId={props.threadRef.environmentId}
      threadIds={card.gate.reviewThreadIds}
      threadRef={props.threadRef}
      cwd={undefined}
    />
  );
  const split = splitProposalSummary(card.body);
  const rest = split?.rest ?? card.body;
  const body = (
    <>
      <WhereItWorks gate={card.gate} />
      {split === null ? null : (
        <div className="min-w-0 text-sm">
          <ChatMarkdown text={split.summary} cwd={undefined} threadRef={props.threadRef} />
        </div>
      )}
      {rest.trim() === "" ? null : (
        <div className="max-h-96 min-w-0 overflow-y-auto rounded-md border border-border/50 p-3 text-sm">
          <ChatMarkdown text={rest} cwd={undefined} threadRef={props.threadRef} />
        </div>
      )}
    </>
  );

  if (display.answered !== null) {
    const label = display.answered;
    const Icon = card.decision === "approved" ? CheckIcon : MinusIcon;
    return (
      <Collapsible data-proposal-card={card.decision} data-proposal-gate={card.gate.code}>
        <CollapsibleTrigger
          render={
            <WorkLogRow
              icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
              label={
                <>
                  {m(TITLE)} · {card.title} · {label}
                </>
              }
              trailing={<ChevronDownIcon className="size-3.5 text-icon-muted" aria-hidden />}
            />
          }
        />
        <CollapsiblePanel>
          <div className="flex flex-col gap-2 pt-2 pb-1 pl-5">
            <div className="flex flex-wrap items-center gap-2">
              <ProposalGateBadge gate={card.gate} />
              <code className="text-xs text-muted-foreground">
                sha256={card.sha256.slice(0, 12)}
              </code>
              {links}
            </div>
            {display.typed === null ? null : (
              <p className="text-sm wrap-anywhere whitespace-pre-wrap">{display.typed}</p>
            )}
            {body}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    );
  }

  return (
    <section
      data-proposal-card="pending"
      data-proposal-gate={card.gate.code}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <FileCheckIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
          {card.title}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <ProposalGateBadge gate={card.gate} />
          <code className="text-xs text-muted-foreground">sha256={card.sha256.slice(0, 12)}</code>
          {links}
        </div>
      </div>
      {body}
      {props.replyMissed ? (
        // oxlint-disable-next-line t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md
        <p className="text-xs text-muted-foreground">Your reply didn't answer this card.</p>
      ) : null}
      {props.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {props.error}
        </p>
      ) : note !== null ? (
        <p className="text-xs text-muted-foreground">{note}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {display.showClose ? (
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => props.onAnswer("close")}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */}
            Close
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() => props.onAnswer("request_changes")}
        >
          <T>Request changes</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled || !display.canApprove}
          data-proposal-approve
          onClick={() => props.onAnswer("approve")}
        >
          <T>Approve</T>
        </Button>
      </div>
    </section>
  );
}

type CommandOf<C> = C extends AtomCommand<infer W, infer A, infer E> ? AtomCommand<W, A, E> : never;

/** The server calls a live card makes, whether this client may answer, and what the server takes. */
export interface ProposalCardServer {
  readonly answer: CommandOf<typeof serverEnvironment.answerProposalCard>;
  readonly refresh: CommandOf<typeof serverEnvironment.refreshProposalCard>;
  readonly canAnswer: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly connectionPhase: (environmentId: EnvironmentId) => Atom.Atom<string | undefined>;
  readonly config: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "proposalTypedReplies"> | null>;
  readonly ownReplyText: (
    threadRef: ScopedThreadRef,
    messageId: MessageId,
  ) => Atom.Atom<string | null>;
}

const NO_REPLY_TEXT = Atom.make<string | null>(null);

const LIVE_PROPOSAL_CARD_SERVER: ProposalCardServer = {
  answer: serverEnvironment.answerProposalCard,
  refresh: serverEnvironment.refreshProposalCard,
  canAnswer: serverEnvironment.answerProposalCard.permissionAtom,
  connectionPhase: environmentPresentations.connectionPhaseAtom,
  config: serverEnvironment.configValueAtom,
  ownReplyText: environmentThreadDetails.ownReplyTextAtom,
};

export function ProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: {
    readonly id: TurnItemId;
    readonly threadId: ThreadId;
    readonly proposalCard: OrchestrationV2ProposalCard;
  };
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly replyMissed: boolean;
  readonly timestampFormat: TimestampFormat;
  /** Defaults to the environment's own; tests pass their own. */
  readonly server?: ProposalCardServer;
}) {
  const m = useMessages();
  const server = props.server ?? LIVE_PROPOSAL_CARD_SERVER;
  const answer = useAtomCommand(server.answer, {
    label: "answer proposal card",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(server.canAnswer(props.environmentId));
  const phase = useAtomValue(server.connectionPhase(props.environmentId));
  const refresh = useAtomCommand(server.refresh, {
    label: "refresh proposal card",
    reportFailure: false,
  });
  const takesClose = useAtomValue(
    server.config(props.environmentId),
    (config) => config?.proposalTypedReplies === true,
  );
  const inherited = props.visibility === "inherited";
  const threadRef = scopeThreadRef(props.environmentId, props.item.threadId);
  // An inherited card's answer is in the original thread, which this one does not load.
  const answeredBy = inherited ? undefined : props.item.proposalCard.answeredByMessageId;
  const typedText = useAtomValue(
    answeredBy === undefined ? NO_REPLY_TEXT : server.ownReplyText(threadRef, answeredBy),
  );
  const display = resolveProposalCardDisplay({
    card: props.item.proposalCard,
    isInherited: inherited,
    serverSupportsTypedReplies: takesClose,
    isConnected: phase === "connected",
    canOperate: canAnswer,
    typedText,
    formatTime: (at) => formatDayAwareTimestamp(at, props.timestampFormat, undefined, undefined, m),
  });
  // Finish line 3b: while the review child runs, ask the server to re-check the stored text. It
  // records the new status on the card, which comes back through the feed and ends this poll.
  const polling = display.shouldPollRefresh;
  const tick = useEffectEvent(
    () =>
      void refresh({
        environmentId: props.environmentId,
        input: { threadId: props.item.threadId, turnItemId: props.item.id },
      }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polling timer that runs while a Review running card is mounted and stops when the gate changes or it unmounts
  useEffect(() => {
    if (!polling) return;
    tick();
    const timer = setInterval(tick, PROPOSAL_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [polling]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const send = async (reply: ProposalAnswer) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.item.threadId,
        turnItemId: props.item.id,
        answer: reply,
        commandId: CommandId.make(randomUUID()),
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(RECORD_FAILED));
  };

  return (
    <ProposalCardView
      card={props.item.proposalCard}
      threadRef={threadRef}
      display={display}
      replyMissed={props.replyMissed && !inherited}
      submitting={submitting}
      error={error}
      onAnswer={(reply) => void send(reply)}
    />
  );
}
