import {
  summarizeWorkBranch,
  WORK_STATUSES,
  type WorkBranchSummary,
  type WorkGraph,
  type WorkNode,
  type WorkStatus,
  type WorkTone,
} from "@t3tools/client-runtime/work/graph";
import { workReadingLabel, workStatusCount } from "@t3tools/client-runtime/work/labels";
import type { WorkReading } from "@t3tools/client-runtime/work/monitor";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleHelpIcon,
  CircleXIcon,
  CircleIcon,
  type LucideIcon,
} from "lucide-react";
import { useMessages } from "gt-react";
import { createContext, use } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";

const TONES: Readonly<Record<WorkTone, { readonly text: string; readonly icon: LucideIcon }>> = {
  failure: { text: "text-destructive-foreground", icon: CircleXIcon },
  question: { text: "text-warning-foreground", icon: CircleHelpIcon },
  gap: { text: "text-foreground", icon: CircleDashedIcon },
  live: { text: "text-info-foreground", icon: CircleDotIcon },
  passed: { text: "text-success-foreground", icon: CircleCheckIcon },
  neutral: { text: "text-muted-foreground", icon: CircleIcon },
};

const STATUS_TONES: Readonly<Record<WorkStatus, WorkTone>> = {
  question: "question",
  failure: "failure",
  gap: "gap",
  pending: "live",
  unchecked: "neutral",
  passed: "passed",
};

export const workToneText = (tone: WorkTone) => TONES[tone].text;

/** Color is never the only cue: the shape differs too, and a label always sits beside it. */
export function WorkToneIcon({ tone, className }: { tone: WorkTone; className?: string }) {
  const Icon = TONES[tone].icon;
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", TONES[tone].text, className)} />;
}

export function WorkCounts({ summary }: { summary: WorkBranchSummary }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-0.5 text-2xs font-medium tabular-nums">
      {WORK_STATUSES.map((status) =>
        summary.counts[status] === 0 ? null : (
          <span key={status} className={workToneText(STATUS_TONES[status])}>
            {workStatusCount(status, summary.counts[status], m)}
          </span>
        ),
      )}
    </span>
  );
}

/** A branch's counts as one phrase, for its accessible name. */
export function workCountsText(graph: WorkGraph, key: string, m: MessageResolver): string {
  const { counts } = summarizeWorkBranch(graph, key);
  return WORK_STATUSES.flatMap((status) =>
    counts[status] === 0 ? [] : [workStatusCount(status, counts[status], m)],
  ).join(", ");
}

/** Host time of the snapshot on screen, so every age in it is measured from the same moment. */
export const WorkNowContext = createContext(0);

export function useWorkTime(): (atMs: number) => string {
  const m = useMessages();
  const nowMs = use(WorkNowContext);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (atMs) =>
    formatDayAwareTimestamp(new Date(atMs).toISOString(), timestampFormat, nowMs, undefined, m);
}

export function WorkReadingText({ reading }: { reading: WorkReading | undefined }) {
  const m = useMessages();
  const nowMs = use(WorkNowContext);
  const formatTime = useWorkTime();
  const label = reading && workReadingLabel(reading, nowMs, formatTime, m);
  if (!label) return null;
  return (
    <span
      className={cn(
        "text-pretty wrap-break-word",
        label.notable ? "font-medium text-warning-foreground" : "text-muted-foreground",
      )}
    >
      {label.text}
    </span>
  );
}

export const agentName = (node: WorkNode) => node.model ?? node.driver ?? null;
