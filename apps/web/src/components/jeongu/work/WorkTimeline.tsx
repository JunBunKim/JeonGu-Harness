import {
  pageOf,
  summarizeWorkBranch,
  workBranch,
  workChildren,
  workNodeTone,
  type WorkGraph,
  type WorkNode,
} from "@t3tools/client-runtime/work/graph";
import type { WorkRecord } from "@t3tools/client-runtime/work/records";
import { T, useGT, useMessages } from "gt-react";
import { use } from "react";

import { cn } from "~/lib/utils";
import {
  WORK_PAGE_SIZE,
  workCardId,
  workLevelKey,
  WorkPager,
  type WorkCanvasProps,
} from "./WorkGraphCanvas";
import {
  useWorkTime,
  WorkCounts,
  workCountsText,
  WorkNowContext,
  WorkToneIcon,
} from "./workPresentation";

/** Enough to show where a lane was busy without drawing every row of a long branch. */
const MAX_TICKS = 60;

interface Lane {
  readonly node: WorkNode;
  readonly lead: boolean;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly queuedMs: number | null;
  readonly ticks: ReadonlyArray<WorkRecord>;
}

function laneOf(
  graph: WorkGraph,
  records: ReadonlyArray<WorkRecord>,
  node: WorkNode,
  lead: boolean,
  nowMs: number,
): Lane {
  const members = lead ? [node] : workBranch(graph, node.key);
  const keys = new Set(members.map((member) => member.key));
  const starts = members.flatMap((member) => member.startedAtMs ?? []);
  const live = members.some((member) => member.startedAtMs !== null && member.endedAtMs === null);
  const ends = members.flatMap((member) => member.endedAtMs ?? []);
  const own = records.filter((record) => keys.has(record.nodeKey));
  const step = Math.ceil(own.length / MAX_TICKS);
  const requested = node.runs[0]?.requestedAtMs ?? null;
  const startMs = starts.length === 0 ? null : Math.min(...starts);
  return {
    node,
    lead,
    startMs,
    endMs: live ? nowMs : ends.length === 0 ? null : Math.max(...ends),
    queuedMs: requested !== null && (startMs === null || requested < startMs) ? requested : null,
    ticks: own.filter((record, index) => record.state === "failed" || index % step === 0),
  };
}

/**
 * When each assignment ran. Lanes share one axis, so overlap is visible; it is only overlap, and no
 * line is drawn for it.
 */
export function WorkTimeline(
  props: WorkCanvasProps & { readonly records: ReadonlyArray<WorkRecord> },
) {
  const { graph, focusKey, records } = props;
  const gt = useGT();
  const m = useMessages();
  const nowMs = use(WorkNowContext);
  const formatTime = useWorkTime();
  const levelKey = workLevelKey(graph, focusKey);
  const level = graph.nodes.get(levelKey);
  if (level === undefined) return null;
  const page = pageOf(workChildren(graph, levelKey), props.page, WORK_PAGE_SIZE);
  const lanes = [level, ...page.keys.flatMap((key) => graph.nodes.get(key) ?? [])].map(
    (node, index) => laneOf(graph, records, node, index === 0, nowMs),
  );
  const times = lanes.flatMap((lane) =>
    [lane.queuedMs, lane.startMs, lane.endMs].flatMap((atMs) => atMs ?? []),
  );
  const fromMs = Math.min(...times);
  const toMs = Math.max(...times);
  const place = (atMs: number) =>
    toMs === fromMs ? 0 : Math.min(100, Math.max(0, ((atMs - fromMs) / (toMs - fromMs)) * 100));
  return (
    <div className="@container/canvas flex flex-col gap-1 rounded-lg border border-border/60 bg-muted/20 p-3">
      {times.length > 0 ? (
        <div
          aria-hidden
          className="grid grid-cols-5 pb-1 text-2xs text-muted-foreground tabular-nums"
        >
          <span className="col-span-3 col-start-3 flex justify-between">
            <span>{formatTime(fromMs)}</span>
            <span>{formatTime(toMs)}</span>
          </span>
        </div>
      ) : null}
      <ul aria-label={gt`Timeline of ${{ name: level.title }}`} className="flex flex-col">
        {lanes.map(({ node, lead, startMs, endMs, queuedMs, ticks }) => {
          const summary = summarizeWorkBranch(graph, node.key);
          const span =
            startMs === null
              ? gt`Not started`
              : gt`${{ start: formatTime(startMs) }} to ${{ end: endMs === null ? "?" : formatTime(endMs) }}`;
          return (
            <li key={node.key} className="border-t border-border/50 first:border-t-0">
              <button
                type="button"
                id={workCardId(node.key)}
                data-work-card=""
                aria-current={node.key === focusKey ? "true" : undefined}
                aria-label={[node.title, span, workCountsText(graph, node.key, m)].join(", ")}
                onClick={() => props.onSelect(node.key)}
                className={cn(
                  "grid w-full cursor-pointer grid-cols-5 items-center rounded-md py-2 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  node.key === focusKey && "bg-info/5",
                )}
              >
                <span className="col-span-2 flex min-w-0 flex-col gap-0.5 pr-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <WorkToneIcon tone={lead ? workNodeTone(node) : summary.tone} />
                    <span dir="auto" className="min-w-0 truncate font-medium">
                      {node.title}
                    </span>
                    {lead ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        <T>Lead</T>
                      </span>
                    ) : null}
                  </span>
                  {lead ? null : <WorkCounts summary={summary} />}
                </span>
                <span aria-hidden className="relative col-span-3 h-7 border-x border-border/60">
                  {queuedMs === null ? null : (
                    <span
                      className="absolute inset-y-3 border-t border-dashed border-muted-foreground"
                      style={{
                        left: `${place(queuedMs)}%`,
                        width: `${place(startMs ?? nowMs) - place(queuedMs)}%`,
                      }}
                    />
                  )}
                  {startMs === null ? null : (
                    <span
                      className="absolute inset-y-1.5 min-w-0.5 rounded-sm border-l-2 border-info bg-info/20"
                      style={{
                        left: `${place(startMs)}%`,
                        width: `${place(endMs ?? startMs) - place(startMs)}%`,
                      }}
                    />
                  )}
                  {ticks.map((record) => (
                    <span
                      key={record.key}
                      className={cn(
                        "absolute inset-y-2.5 w-0.5",
                        record.state === "failed" ? "bg-destructive" : "bg-foreground/35",
                      )}
                      style={{ left: `${place(record.atMs)}%` }}
                    />
                  ))}
                </span>
              </button>
              {node.key === focusKey ? props.inspector : null}
            </li>
          );
        })}
      </ul>
      <WorkPager
        {...page}
        shown={page.keys.length}
        label={<T>Direct assignments</T>}
        previousLabel={gt`Previous agents`}
        nextLabel={gt`Next agents`}
        onPage={props.onPage}
      />
      <p className="pt-1.5 text-2xs text-pretty text-muted-foreground">
        <T>
          Each mark is a loaded record. Dashed time was spent queued. Overlap alone shows no
          dependency.
        </T>
      </p>
    </div>
  );
}
