import {
  pageOf,
  summarizeWorkBranch,
  workChildren,
  workNodeTone,
  type WorkGraph,
  type WorkNode,
} from "@t3tools/client-runtime/work/graph";
import { WORK_RELATION_LABELS, workStateLabel } from "@t3tools/client-runtime/work/labels";
import type { WorkReading } from "@t3tools/client-runtime/work/monitor";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MergeIcon,
} from "lucide-react";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  agentName,
  WorkCounts,
  workCountsText,
  WorkReadingText,
  WorkToneIcon,
} from "./workPresentation";

export const WORK_PAGE_SIZE = 3;

const NOTABLE: ReadonlySet<WorkReading["kind"]> = new Set([
  "quiet",
  "output_quiet",
  "uncertain",
  "command",
]);

export function workCardId(nodeKey: string) {
  return `work-card-${nodeKey}`;
}

/** The agent a level is drawn around: the focused one, or its parent when it leads nobody. */
export const workLevelKey = (graph: WorkGraph, focusKey: string): string => {
  const parentKey = graph.nodes.get(focusKey)?.parentKey;
  return workChildren(graph, focusKey).length === 0 && parentKey && graph.nodes.has(parentKey)
    ? parentKey
    : focusKey;
};

/** A review drawn below its inputs, when those inputs are recorded on this level. */
export function workLevel(graph: WorkGraph, levelKey: string) {
  const children = workChildren(graph, levelKey);
  const joins = children.flatMap((key) => {
    const inputs = graph.links.filter(
      (link) => link.toKey === key && children.includes(link.fromKey),
    );
    return inputs.length === 0 ? [] : [{ key, inputs: inputs.map((link) => link.fromKey) }];
  });
  const joinKeys = new Set(joins.map((join) => join.key));
  return { assignments: children.filter((key) => !joinKeys.has(key)), joins };
}

function WorkCard(props: {
  readonly graph: WorkGraph;
  readonly node: WorkNode;
  readonly reading: WorkReading | undefined;
  readonly selected: boolean;
  readonly dashed?: boolean;
  /** The branch's own lead at the top of its level, described by itself and not its branch. */
  readonly leader?: boolean;
  readonly note?: ReactNode;
  readonly onSelect: (key: string) => void;
}) {
  const { graph, node, reading } = props;
  const gt = useGT();
  const m = useMessages();
  const branch = summarizeWorkBranch(graph, node.key);
  const leads = workChildren(graph, node.key).length > 0;
  const agent = agentName(node);
  const state = workStateLabel(node, m);
  const group = leads && !props.leader;
  const size = gt`${plural(
    { count: branch.agentCount },
    {
      one: part`${{ count: branch.agentCount }} agent`,
      other: part`${{ count: branch.agentCount }} agents`,
    },
  )}`;
  return (
    <button
      type="button"
      id={workCardId(node.key)}
      data-work-card=""
      aria-current={props.selected ? "true" : undefined}
      aria-label={[
        node.title,
        m(WORK_RELATION_LABELS[node.relation]),
        ...(group ? [size, workCountsText(graph, node.key, m)] : [state]),
      ].join(", ")}
      onClick={() => props.onSelect(node.key)}
      className={cn(
        "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.dashed && "border-dashed",
        props.selected && "border-info/60 bg-info/5",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <WorkToneIcon tone={props.leader ? workNodeTone(node) : branch.tone} />
        <span dir="auto" className="min-w-0 flex-1 truncate font-medium text-foreground">
          {node.title}
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
          {group ? size : agent}
        </span>
        {group ? (
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
      </span>
      {node.currentTask ? (
        <span dir="auto" className="line-clamp-2 text-muted-foreground">
          {node.currentTask}
        </span>
      ) : null}
      {group ? (
        <WorkCounts summary={branch} />
      ) : (
        <span className="text-2xs font-medium text-muted-foreground">{state}</span>
      )}
      {reading !== undefined && NOTABLE.has(reading.kind) ? (
        <span className="text-2xs">
          <WorkReadingText reading={reading} />
        </span>
      ) : null}
      {props.note}
    </button>
  );
}

export interface WorkCanvasProps {
  readonly graph: WorkGraph;
  readonly readings: ReadonlyMap<string, WorkReading>;
  readonly focusKey: string;
  readonly page: number;
  readonly onPage: (page: number) => void;
  readonly onSelect: (key: string) => void;
  /** Shown right under the selected card; the wide layout shows the inspector beside instead. */
  readonly inspector: ReactNode;
}

export function WorkPager(props: {
  readonly first: number;
  readonly shown: number;
  readonly total: number;
  readonly page: number;
  readonly pageCount: number;
  readonly label: ReactNode;
  readonly previousLabel: string;
  readonly nextLabel: string;
  readonly onPage: (page: number) => void;
}) {
  if (props.pageCount <= 1) return null;
  return (
    <div className="flex items-center justify-center gap-2 text-2xs text-muted-foreground tabular-nums">
      <Button
        variant="ghost"
        size="icon-micro"
        aria-label={props.previousLabel}
        disabled={props.page === 0}
        onClick={() => props.onPage(props.page - 1)}
      >
        <ChevronLeftIcon />
      </Button>
      <span>
        {props.label} {props.first + 1}–{props.first + props.shown} / {props.total}
      </span>
      <Button
        variant="ghost"
        size="icon-micro"
        aria-label={props.nextLabel}
        disabled={props.page >= props.pageCount - 1}
        onClick={() => props.onPage(props.page + 1)}
      >
        <ChevronRightIcon />
      </Button>
    </div>
  );
}

/**
 * One level: a lead, its assignments and any review that names them as inputs. Assignments stack on
 * a shared connector in a narrow panel and spread across a wide one.
 */
export function WorkGraphCanvas(props: WorkCanvasProps) {
  const { graph, focusKey, readings } = props;
  const gt = useGT();
  const levelKey = workLevelKey(graph, focusKey);
  const level = graph.nodes.get(levelKey);
  if (level === undefined) return null;
  const { assignments, joins } = workLevel(graph, levelKey);
  const page = pageOf(assignments, props.page, WORK_PAGE_SIZE);
  const card = (
    key: string,
    extra: { leader?: boolean; dashed?: boolean; note?: ReactNode } = {},
  ) => {
    const node = graph.nodes.get(key);
    return node === undefined ? null : (
      <>
        <WorkCard
          graph={graph}
          node={node}
          reading={readings.get(key)}
          selected={key === focusKey}
          onSelect={props.onSelect}
          {...extra}
        />
        {key === focusKey ? props.inspector : null}
      </>
    );
  };
  const columns = Math.min(page.keys.length, WORK_PAGE_SIZE);
  return (
    <div className="@container/canvas flex flex-col items-stretch rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="@xl/canvas:mx-auto @xl/canvas:w-full @xl/canvas:max-w-sm">
        {card(levelKey, { leader: true })}
      </div>
      {page.keys.length > 0 ? (
        <>
          <span aria-hidden className="ml-3 h-3 w-px bg-info/50 @xl/canvas:mx-auto" />
          <ul
            aria-label={gt`Assigned by ${{ name: level.title }}`}
            style={{ "--work-columns": columns } as React.CSSProperties}
            className="ml-3 flex min-w-0 flex-col gap-2 border-l border-info/50 pl-5 @xl/canvas:ml-0 @xl/canvas:grid @xl/canvas:grid-cols-[repeat(var(--work-columns),minmax(0,1fr))] @xl/canvas:gap-3 @xl/canvas:border-l-0 @xl/canvas:pl-0"
          >
            {page.keys.map((key, index) => (
              <li key={key} className="relative min-w-0 @xl/canvas:pt-5">
                {/* Narrow: a tick off the shared line. Wide: a drop from the bar across. */}
                <span
                  aria-hidden
                  className="absolute top-4.5 -left-5 flex w-5 items-center text-info/80 @xl/canvas:hidden"
                >
                  <span className="h-px flex-1 bg-info/50" />
                  <ArrowRightIcon className="-ml-1.5 size-3" />
                </span>
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-0 hidden h-px bg-info/50 @xl/canvas:block",
                    index === 0 ? "left-1/2" : "-left-1.5",
                    index === page.keys.length - 1 ? "right-1/2" : "-right-1.5",
                  )}
                />
                <span
                  aria-hidden
                  className="absolute top-0 left-1/2 hidden h-5 -translate-x-1/2 flex-col items-center text-info/80 @xl/canvas:flex"
                >
                  <span className="w-px flex-1 bg-info/50" />
                  <ArrowDownIcon className="-mt-2 size-3" />
                </span>
                {card(key)}
              </li>
            ))}
          </ul>
          <div className="pt-2 empty:hidden">
            <WorkPager
              {...page}
              shown={page.keys.length}
              label={<T>Direct assignments</T>}
              previousLabel={gt`Previous agents`}
              nextLabel={gt`Next agents`}
              onPage={props.onPage}
            />
          </div>
        </>
      ) : null}
      {joins.map(({ key, inputs }) => (
        <div
          key={key}
          className="ml-3 pt-1 @xl/canvas:mx-auto @xl/canvas:w-full @xl/canvas:max-w-sm"
        >
          <span
            aria-hidden
            className="flex h-5 w-3 flex-col items-center text-muted-foreground @xl/canvas:mx-auto"
          >
            <span className="w-0 flex-1 border-l border-dashed border-current" />
            <ArrowDownIcon className="-mt-2 size-3" />
          </span>
          {card(key, {
            dashed: true,
            note: (
              <span className="flex min-w-0 items-start gap-1 text-2xs text-muted-foreground">
                <MergeIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
                <span dir="auto" className="min-w-0 wrap-break-word">
                  <T>
                    Requires{" "}
                    <Var>{inputs.map((input) => graph.nodes.get(input)?.title).join(", ")}</Var>
                  </T>
                </span>
              </span>
            ),
          })}
        </div>
      ))}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-2.5 text-2xs text-muted-foreground">
        {page.keys.length > 0 ? (
          <span className="inline-flex items-center gap-1">
            <ArrowRightIcon aria-hidden className="size-3 text-info/80" />
            <T>Assigned</T>
          </span>
        ) : null}
        {joins.length > 0 ? (
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="w-3 border-t border-dashed border-current" />
            <T>Recorded as required</T>
          </span>
        ) : null}
        {graph.partial ? (
          <span>
            <T>Partial · Counts cover loaded agents only</T>
          </span>
        ) : null}
      </p>
    </div>
  );
}
