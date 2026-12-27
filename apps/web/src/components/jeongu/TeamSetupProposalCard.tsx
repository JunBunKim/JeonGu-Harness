import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildTeamSetupAnswerInput,
  buildTeamSetupProposalView,
} from "@t3tools/client-runtime/team-setup-proposal";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { TeamSetupProposal } from "@t3tools/contracts/workflow";
import type * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, TriangleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

type CommandOf<C> = C extends AtomCommand<infer W, infer A, infer E> ? AtomCommand<W, A, E> : never;

/** What the card asks of its server. Tests pass their own. */
export interface TeamSetupProposalServer {
  readonly answer: CommandOf<typeof serverEnvironment.answerTeamSetupProposal>;
  readonly canAnswer: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly settings: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerSettings, "botsEnabled"> | null>;
}

const LIVE_SERVER: TeamSetupProposalServer = {
  answer: serverEnvironment.answerTeamSetupProposal,
  canAnswer: serverEnvironment.answerTeamSetupProposal.permissionAtom,
  settings: serverEnvironment.settingsValueAtom,
};

const TONE_VARIANT = { strong: "success", caution: "warning", warning: "error" } as const;
const STATUS_VARIANT = {
  pending: "info",
  accepted: "success",
  declined: "outline",
  superseded: "outline",
} as const;
const HEAD = "text-xs font-medium text-foreground";

/** A bot team an agent proposed in a setup chat. Nothing is saved until a person accepts it. */
export function TeamSetupProposalCard(props: {
  readonly environmentId: EnvironmentId;
  /** The thread on screen, which for a fork is not the one that can answer. */
  readonly currentThreadId: ThreadId;
  readonly proposal: TeamSetupProposal;
  readonly server?: TeamSetupProposalServer;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const server = props.server ?? LIVE_SERVER;
  const answer = useAtomCommand(server.answer, {
    label: "answer team setup proposal",
    reportFailure: false,
  });
  const canAccept = useAtomValue(server.canAnswer(environmentId));
  const botsEnabled = useAtomValue(
    server.settings(environmentId),
    (settings) => settings?.botsEnabled === true,
  );
  const [sending, setSending] = useState<"accept" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The server's own answer, shown until the updated card comes back through the thread.
  const [settled, setSettled] = useState<TeamSetupProposal["status"] | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const proposal =
    settled !== null && props.proposal.status === "pending"
      ? { ...props.proposal, status: settled }
      : props.proposal;
  const view = buildTeamSetupProposalView(proposal, {
    currentThreadId: props.currentThreadId,
    canAccept,
    botsEnabled,
    resolve: m,
  });

  const send = async (action: "accept" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(action);
    setError(null);
    const result = await answer({
      environmentId,
      input: buildTeamSetupAnswerInput(props.proposal, action),
    });
    inFlight.current = false;
    setSending(null);
    if (result._tag === "Success") setSettled(result.value.status);
    else if (!isAtomCommandInterrupted(result)) setError(atomCommandFailureMessage(result));
  };

  const { acceptDisabledReason, declineDisabledReason } = view;
  return (
    <section
      aria-label={gt`Bot team proposal`}
      data-team-setup-proposal={proposal.status}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4 text-sm wrap-anywhere"
    >
      <div className="flex flex-wrap items-center gap-2">
        <BotIcon className="size-4 shrink-0 text-icon-muted" aria-hidden />
        <h3 className="font-medium">
          <T>Bot team proposal</T>
        </h3>
        <Badge variant={STATUS_VARIANT[proposal.status]}>{view.statusLabel}</Badge>
      </div>
      <p dir="auto" className="whitespace-pre-wrap">
        {proposal.summary}
      </p>
      {view.directDraftWarning !== null && (
        <Alert variant="warning" controlAlignment="first-line">
          <TriangleAlertIcon />
          <AlertTitle>
            <T>This check may never look at the draft</T>
          </AlertTitle>
          <AlertDescription>{view.directDraftWarning}</AlertDescription>
        </Alert>
      )}
      <div>
        <h4 className={HEAD}>
          <T>What changes</T>
        </h4>
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
          {view.changes.map((change) => (
            <li key={change} dir="auto">
              {change}
            </li>
          ))}
        </ul>
      </div>
      {view.enforcementBadges.length > 0 && (
        <div>
          <h4 className={HEAD}>
            <T>How firmly each Bot is held to its limits</T>
          </h4>
          <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
            {view.enforcementBadges.map((badge) => (
              <li
                key={JSON.stringify([badge.botId, badge.name, badge.detail])}
                className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
              >
                <span className="text-foreground">{badge.name}</span>
                <Badge variant={TONE_VARIANT[badge.tone]}>{badge.label}</Badge>
                <span>{badge.detail}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h4 className={HEAD}>
          <T>Check files</T>
        </h4>
        <p className="mt-1 text-xs text-muted-foreground">{gt`Check runs: ${{ mode: view.checkModeLabel }}`}</p>
        <ul className="mt-1 space-y-0.5 font-mono text-xs text-muted-foreground">
          {view.checkFiles.map(({ path, shortHash }) => (
            <li key={path}>{`${path} · ${shortHash}`}</li>
          ))}
        </ul>
      </div>
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {acceptDisabledReason !== null && (
        <p className="text-xs text-muted-foreground">{acceptDisabledReason}</p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost-muted"
          disabled={sending !== null || declineDisabledReason !== null}
          onClick={() => void send("decline")}
        >
          {sending === "decline" ? gt`Declining…` : gt`Decline`}
        </Button>
        <Button
          size="sm"
          disabled={sending !== null || acceptDisabledReason !== null}
          onClick={() => void send("accept")}
        >
          {sending === "accept" ? gt`Saving…` : gt`Accept & Save`}
        </Button>
      </div>
    </section>
  );
}
