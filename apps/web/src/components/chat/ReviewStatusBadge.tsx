import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProposalGateStatus,
  OrchestrationV2ReviewStatus,
} from "@t3tools/contracts/orchestrationV2";
import { familyList, proposalGateStatus } from "@t3tools/client-runtime/proposal-card";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { msg, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import ChatMarkdown from "../ChatMarkdown";

const TURN = {
  none: { label: msg("No cross-family review this turn"), tone: "outline" },
  running: { label: msg("Cross-family review running"), tone: "info" },
  accepted: { label: msg("Cross-family review accepted this turn"), tone: "success" },
  changes_pending: { label: msg("Cross-family review: changes pending"), tone: "warning" },
  rejected: { label: msg("Cross-family review: rejected"), tone: "error" },
  missing_verdict: { label: msg("Cross-family review ended without verdict"), tone: "warning" },
  same_family_only: { label: msg("Same-family review only this turn"), tone: "warning" },
  unavailable: { label: msg("Unreviewed: review database unavailable"), tone: "error" },
} as const;
const TURN_UNKNOWN = { label: msg("Review status not recorded"), tone: "outline" } as const;

/** Server-derived review status of the turn a Question Dialog opened in. Never from the agent. */
export function ReviewStatusBadge(props: {
  readonly status: OrchestrationV2ReviewStatus | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | undefined;
}) {
  const m = useMessages();
  const state = props.status?.state;
  const known = state !== undefined && Object.hasOwn(TURN, state);
  const entry = known ? TURN[state as keyof typeof TURN] : TURN_UNKNOWN;
  const families = state === "accepted" ? familyList(props.status?.families ?? []) : "";
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
      data-review-status={known ? state : "unknown"}
    >
      <Badge variant={entry.tone} size="sm">
        {m(entry.label)}
        {families === "" ? null : ` (${families})`}
      </Badge>
      <ReviewThreadLinks
        environmentId={props.threadRef.environmentId}
        threadIds={props.status?.reviewThreadIds ?? []}
        threadRef={props.threadRef}
        cwd={props.cwd}
      />
    </div>
  );
}

/** The proposal gate's answer for one card's exact hash. */
export function ProposalGateBadge(props: { readonly gate: OrchestrationV2ProposalGateStatus }) {
  const m = useMessages();
  const { label, tone } = proposalGateStatus(props.gate, m);
  return (
    <Badge
      variant={tone}
      size="sm"
      data-proposal-gate={props.gate.code}
      {...(props.gate.reviewMode === undefined
        ? {}
        : { "data-proposal-review-mode": props.gate.reviewMode })}
    >
      {label}
    </Badge>
  );
}

export function ReviewThreadLinks(props: {
  readonly environmentId: EnvironmentId;
  readonly threadIds: ReadonlyArray<string>;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | undefined;
}) {
  if (props.threadIds.length === 0) return null;
  const text = props.threadIds
    .map((threadId) =>
      formatThreadLink({ environmentId: props.environmentId, threadId: threadId as ThreadId }),
    )
    .join(" ");
  return (
    <span className="min-w-0 text-xs" data-review-links>
      <ChatMarkdown text={text} cwd={props.cwd} threadRef={props.threadRef} inline />
    </span>
  );
}
