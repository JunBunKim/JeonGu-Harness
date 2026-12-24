import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProposalGateStatus,
  OrchestrationV2ReviewStatus,
} from "@t3tools/contracts/orchestrationV2";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { msg, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import ChatMarkdown from "../ChatMarkdown";

type Tone = "success" | "warning" | "error" | "info" | "outline";

const FAMILY_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
const familyList = (families: ReadonlyArray<string>) =>
  families.map((family) => FAMILY_NAMES[family] ?? family).join(", ");

const TURN = {
  none: { label: msg("No cross-family review this turn"), tone: "outline" },
  running: { label: msg("Cross-family review running"), tone: "info" },
  accepted: { label: msg("Cross-family review accepted this turn"), tone: "success" },
  changes_pending: { label: msg("Cross-family review: changes pending"), tone: "warning" },
  rejected: { label: msg("Cross-family review: rejected"), tone: "error" },
  missing_verdict: { label: msg("Cross-family review ended without verdict"), tone: "warning" },
  same_family_only: { label: msg("Same-family review only this turn"), tone: "warning" },
  unavailable: { label: msg("Unreviewed: review database unavailable"), tone: "error" },
} as const satisfies Record<string, { label: unknown; tone: Tone }>;
const TURN_UNKNOWN = { label: msg("Review status not recorded"), tone: "outline" } as const;

const GATE = {
  READY: { label: msg("Reviewed & accepted"), tone: "success" },
  SPLIT: { label: msg("Disputed (2 rounds)"), tone: "warning" },
  NO_REVIEW: { label: msg("Unreviewed"), tone: "outline" },
  SAME_FAMILY: { label: msg("Same-family only"), tone: "warning" },
  REVIEW_RUNNING: { label: msg("Review running"), tone: "info" },
  CHANGES_NEED_CONFIRMATION: { label: msg("Changes pending"), tone: "warning" },
  REVIEW_REJECTED: { label: msg("Rejected"), tone: "error" },
  MISSING_VERDICT_LINE: { label: msg("Review failed / missing verdict"), tone: "warning" },
  DB_UNAVAILABLE: { label: msg("Unreviewed: review database unavailable"), tone: "error" },
} as const satisfies Record<string, { label: unknown; tone: Tone }>;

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
  const known = Object.hasOwn(GATE, props.gate.code);
  const entry = known ? GATE[props.gate.code as keyof typeof GATE] : GATE.NO_REVIEW;
  const families = props.gate.code === "READY" ? familyList(props.gate.families) : "";
  const freshContext = props.gate.reviewMode === "fresh-context";
  const tone: Tone = freshContext && props.gate.code === "READY" ? "info" : entry.tone;
  const label =
    freshContext && props.gate.code === "READY"
      ? families === ""
        ? m(msg("Fresh-context review (same family)"))
        : m(msg`Fresh-context review (same family · ${{ families }})`)
      : freshContext && props.gate.code === "SPLIT"
        ? m(msg("Disputed (2 rounds · fresh-context, same family)"))
        : families === ""
          ? m(entry.label)
          : m(msg`Reviewed & accepted by ${{ families }}`);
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
