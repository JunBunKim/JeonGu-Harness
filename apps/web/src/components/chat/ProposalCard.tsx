import type {
  EnvironmentId,
  OrchestrationV2ProposalCard,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";
import { T, msg, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, FileCheckIcon, MinusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ProposalGateBadge, ReviewThreadLinks } from "./ReviewStatusBadge";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Proposal");
const APPROVED = msg("Approved");
const APPROVED_UNREVIEWED = msg("Approved without accepted review");
const CHANGES_REQUESTED = msg("Changes requested");
const RECORD_FAILED = msg("Could not record your answer.");
const NOT_ACCEPTED = msg(
  "No accepted cross-family review covers this exact proposal now. Approve without accepted review to go ahead anyway.",
);

export type ProposalAnswer = "approve" | "request_changes";

/** How often a pending `Review running` card asks the server to re-check its review. */
export const PROPOSAL_REFRESH_INTERVAL_MS = 5_000;

export interface ProposalCardViewProps {
  readonly card: OrchestrationV2ProposalCard;
  readonly threadRef: ScopedThreadRef;
  readonly canAnswer: boolean;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly onAnswer: (answer: ProposalAnswer, allowUnreviewed: boolean) => void;
}

/** The card itself, without the server call, so its locks can be checked on their own. */
export function ProposalCardView(props: ProposalCardViewProps) {
  const m = useMessages();
  const { card } = props;
  const [confirmingUnreviewed, setConfirmingUnreviewed] = useState(false);
  const locked = !card.gate.ok;
  const disabled = props.submitting || !props.canAnswer;
  const links = (
    <ReviewThreadLinks
      environmentId={props.threadRef.environmentId}
      threadIds={card.gate.reviewThreadIds}
      threadRef={props.threadRef}
      cwd={undefined}
    />
  );
  const body = (
    <div className="max-h-96 min-w-0 overflow-y-auto rounded-md border border-border/50 p-3 text-sm">
      <ChatMarkdown text={card.body} cwd={undefined} threadRef={props.threadRef} />
    </div>
  );

  if (card.decision !== "pending") {
    const label =
      card.decision === "approved"
        ? card.approvedWithoutAcceptedReview === true
          ? m(APPROVED_UNREVIEWED)
          : m(APPROVED)
        : m(CHANGES_REQUESTED);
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
      {props.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {props.error}
        </p>
      ) : !props.canAnswer ? (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who can run agents on this machine can answer it.</T>
        </p>
      ) : locked ? (
        <p className="text-xs text-muted-foreground">
          <T>
            T3 found no accepted cross-family review for this exact text, so plain Approve is
            locked.
          </T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {locked && confirmingUnreviewed ? (
          <>
            <span className="text-xs text-muted-foreground">
              <T>Approve without an accepted review?</T>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              disabled={disabled}
              onClick={() => setConfirmingUnreviewed(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={disabled}
              data-proposal-confirm-unreviewed
              onClick={() => props.onAnswer("approve", true)}
            >
              <T>Confirm</T>
            </Button>
          </>
        ) : locked ? (
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            disabled={disabled}
            data-proposal-approve-unreviewed
            onClick={() => setConfirmingUnreviewed(true)}
          >
            <T>Approve without accepted review</T>
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() => props.onAnswer("request_changes", false)}
        >
          <T>Request changes</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled || locked}
          data-proposal-approve
          onClick={() => props.onAnswer("approve", false)}
        >
          <T>Approve</T>
        </Button>
      </div>
    </section>
  );
}

type CommandOf<C> = C extends AtomCommand<infer W, infer A, infer E> ? AtomCommand<W, A, E> : never;

/** The server calls a live card makes: answer, re-check, and whether this client may answer. */
export interface ProposalCardServer {
  readonly answer: CommandOf<typeof serverEnvironment.answerProposalCard>;
  readonly refresh: CommandOf<typeof serverEnvironment.refreshProposalCard>;
  readonly canAnswer: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}

const LIVE_PROPOSAL_CARD_SERVER: ProposalCardServer = {
  answer: serverEnvironment.answerProposalCard,
  refresh: serverEnvironment.refreshProposalCard,
  canAnswer: serverEnvironment.answerProposalCard.permissionAtom,
};

export function ProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: {
    readonly id: TurnItemId;
    readonly threadId: ThreadId;
    readonly proposalCard: OrchestrationV2ProposalCard;
  };
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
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
  const refresh = useAtomCommand(server.refresh, {
    label: "refresh proposal card",
    reportFailure: false,
  });
  const answerable = canAnswer && props.visibility !== "inherited";
  // Finish line 3b: while the review child runs, ask the server to re-check the stored text. It
  // records the new status on the card, which comes back through the feed and ends this poll.
  const polling =
    answerable &&
    props.item.proposalCard.decision === "pending" &&
    props.item.proposalCard.gate.code === "REVIEW_RUNNING";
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

  const send = async (reply: ProposalAnswer, allowUnreviewed: boolean) => {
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
        ...(allowUnreviewed ? { allowUnreviewed: true } : {}),
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      typeof failure === "object" &&
        failure !== null &&
        "reason" in failure &&
        failure.reason === "review_not_accepted"
        ? m(NOT_ACCEPTED)
        : m(RECORD_FAILED),
    );
  };

  return (
    <ProposalCardView
      card={props.item.proposalCard}
      threadRef={scopeThreadRef(props.environmentId, props.item.threadId)}
      canAnswer={answerable}
      submitting={submitting}
      error={error}
      onAnswer={(reply, allowUnreviewed) => void send(reply, allowUnreviewed)}
    />
  );
}
