import {
  pageShowing,
  summarizeWork,
  workPath,
  workReturnKey,
  workShortcuts,
  type WorkNode,
  type WorkTone,
} from "@t3tools/client-runtime/work/graph";
import {
  WORK_RELATION_LABELS,
  workReadingLabel,
  workStateLabel,
  workStatusCount,
} from "@t3tools/client-runtime/work/labels";
import type { EarlierWorkPage } from "@t3tools/client-runtime/work/records";
import type { WorkSnapshot } from "@t3tools/client-runtime/work/session";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { Fragment, useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  WORK_PAGE_SIZE,
  workCardId,
  WorkGraphCanvas,
  workLevel,
  workLevelKey,
} from "./WorkGraphCanvas";
import { WorkHistory } from "./WorkHistory";
import { WorkInspector, type WorkInspectorProps } from "./WorkInspector";
import { useWorkTime, WorkNowContext, WorkToneIcon, workToneText } from "./workPresentation";
import { WorkTimeline } from "./WorkTimeline";

/** Room for the graph and the inspector side by side. */
const WIDE_PX = 860;
const ATTENTION_ROWS = 4;

type WorkLens = "graph" | "timeline" | "history";

export interface WorkViewProps extends Pick<
  WorkInspectorProps,
  "host" | "diagnostics" | "onOpenThread" | "onOpenEnvironmentDiagnostics"
> {
  readonly snapshot: WorkSnapshot;
  readonly onFocus: (key: string) => void;
  readonly onLoadEarlier: (input: EarlierWorkPage["input"]) => void;
  readonly onRetryFamily: () => void;
  /** Loads the steps of the workflow run this chat is a step of; null when there is none. */
  readonly workflow: ReactNode;
}

interface Attention {
  readonly id: string;
  readonly nodeKey: string;
  readonly tone: WorkTone;
  readonly text: string;
}

/** Decisions first, then failures, then what monitoring noticed, then gaps in the record. */
function useAttention({ graph, notices, readings, hostNowMs }: WorkSnapshot) {
  const m = useMessages();
  const gt = useGT();
  const formatTime = useWorkTime();
  const shortcuts = workShortcuts(graph).map(({ nodeKey, status }): Attention => {
    const node = graph.nodes.get(nodeKey)!;
    return {
      id: `${status}:${nodeKey}`,
      nodeKey,
      tone: status,
      text:
        status === "question"
          ? gt`Needs your answer`
          : status === "failure"
            ? (node.failure ?? workStateLabel(node, m))
            : node.gaps.length > 0
              ? gt`Earlier attempts have no details`
              : gt`State unknown`,
    };
  });
  const noticed = notices.map(({ key, nodeKey }): Attention => {
    const reading = readings.get(nodeKey);
    const node = graph.nodes.get(nodeKey);
    const label = reading && workReadingLabel(reading, hostNowMs, formatTime, m);
    return {
      id: key,
      nodeKey,
      tone: "gap",
      text: [node && workStateLabel(node, m), label?.text].filter(Boolean).join(" · "),
    };
  });
  return [
    ...shortcuts.filter((entry) => entry.tone !== "gap"),
    ...noticed,
    ...shortcuts.filter((entry) => entry.tone === "gap"),
  ];
}

function SummaryStrip({
  snapshot,
  onFocus,
}: {
  snapshot: WorkSnapshot;
  onFocus: (key: string) => void;
}) {
  const { graph, coverage, readings } = snapshot;
  const gt = useGT();
  const m = useMessages();
  const { counts } = summarizeWork(graph);
  const nodes = [...graph.nodes.values()];
  const byReading = (...kinds: ReadonlyArray<string>) =>
    nodes.find((node) => kinds.includes(readings.get(node.key)?.kind ?? ""))?.key;
  const byShortcut = (status: "question" | "failure") =>
    workShortcuts(graph).find((entry) => entry.status === status)?.nodeKey;
  const queued = nodes.filter((node) => node.phase === "queued" || node.phase === "held");
  const items = [
    {
      count: counts.question,
      label: workStatusCount("question", counts.question, m),
      tone: "question" as const,
      nodeKey: byShortcut("question"),
    },
    {
      count: counts.failure,
      label: workStatusCount("failure", counts.failure, m),
      tone: "failure" as const,
      nodeKey: byShortcut("failure"),
    },
    {
      count: coverage.quiet,
      label: gt`${{ count: coverage.quiet }} quiet`,
      tone: "question" as const,
      nodeKey: byReading("quiet", "output_quiet"),
    },
    {
      count: queued.length,
      label: gt`${{ count: queued.length }} queued`,
      tone: "neutral" as const,
      nodeKey: queued[0]?.key,
    },
    {
      count: coverage.updateGaps,
      label: gt`${plural(
        { count: coverage.updateGaps },
        {
          one: part`${{ count: coverage.updateGaps }} update gap`,
          other: part`${{ count: coverage.updateGaps }} update gaps`,
        },
      )}`,
      tone: "gap" as const,
      nodeKey: byReading("uncertain"),
    },
  ].filter((item) => item.count > 0);
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
        {items.length === 0 ? (
          <span className="text-muted-foreground">
            <T>Nothing needs you</T>
          </span>
        ) : (
          items.map((item, index) => (
            <Fragment key={item.label}>
              {index > 0 ? (
                <span aria-hidden className="text-muted-foreground">
                  ·
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => item.nodeKey !== undefined && onFocus(item.nodeKey)}
                className={cn(
                  "cursor-pointer rounded-sm px-0.5 font-medium tabular-nums underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  workToneText(item.tone),
                )}
              >
                {item.label}
              </button>
            </Fragment>
          ))
        )}
      </div>
      <p className="text-2xs text-muted-foreground tabular-nums">
        {[
          gt`Watching ${{ watched: coverage.watched }} of ${{ known: coverage.known }} known agents`,
          ...(coverage.snapshots > 0
            ? [
                gt`${plural(
                  { count: coverage.snapshots },
                  {
                    one: part`${{ count: coverage.snapshots }} snapshot only`,
                    other: part`${{ count: coverage.snapshots }} snapshots only`,
                  },
                )}`,
              ]
            : []),
          ...(coverage.parentOnly > 0
            ? [gt`${{ count: coverage.parentOnly }} known only from a parent`]
            : []),
          ...(coverage.unknown > 0 ? [gt`${{ count: coverage.unknown }} not loaded`] : []),
        ].join(" · ")}
      </p>
    </div>
  );
}

function AttentionList({
  entries,
  snapshot,
  onFocus,
}: {
  entries: ReadonlyArray<Attention>;
  snapshot: WorkSnapshot;
  onFocus: (key: string) => void;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  if (entries.length === 0) return null;
  const { graph } = snapshot;
  const nameOf = (nodeKey: string) =>
    workPath(graph, nodeKey)
      .filter((node) => node.key !== graph.rootKey && node.key !== graph.leadKey)
      .map((node) => node.title)
      .join(" › ") || gt`Lead`;
  return (
    <div className="flex flex-col gap-0.5">
      <ul aria-label={gt`Needs attention`} className="flex flex-col">
        {(all ? entries : entries.slice(0, ATTENTION_ROWS)).map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              onClick={() => onFocus(entry.nodeKey)}
              className="flex w-full cursor-pointer items-start gap-1.5 rounded-md px-1 py-1 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <WorkToneIcon tone={entry.tone} className="mt-0.5" />
              <span className="line-clamp-2 min-w-0 wrap-break-word">
                <bdi className="font-medium">{nameOf(entry.nodeKey)}</bdi>
                <span className="text-muted-foreground"> · {entry.text}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {entries.length > ATTENTION_ROWS ? (
        <div>
          <Button size="micro" variant="ghost-muted" onClick={() => setAll(!all)}>
            {all ? gt`Show fewer` : gt`Show ${{ count: entries.length - ATTENTION_ROWS }} more`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function RequestHeader({
  snapshot,
  onOpenThread,
}: Pick<WorkViewProps, "snapshot" | "onOpenThread">) {
  const { graph, records, connected, responsiveness } = snapshot;
  const gt = useGT();
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const lead = graph.nodes.get(graph.leadKey);
  const request = records.find(
    (record) =>
      record.nodeKey === graph.leadKey &&
      (record.kind === "request" || record.kind === "instruction"),
  );
  return (
    <header className="flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span dir="auto" className="min-w-0 truncate text-sm font-medium">
          {request?.title ?? lead?.title ?? gt`This request`}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
        />
      </button>
      {open ? (
        <div id={detailId} className="flex flex-col gap-1.5 rounded-md border border-border/60 p-2">
          <p
            dir="auto"
            className="max-h-40 overflow-y-auto text-xs wrap-break-word whitespace-pre-wrap"
          >
            {request?.detail ?? request?.title ?? <T>The original request is not loaded here.</T>}
          </p>
          {lead?.target ? (
            <div>
              <Button size="xs" variant="outline" onClick={() => onOpenThread(lead)}>
                <T>Open in the chat</T>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div role="status" className="text-xs font-medium text-warning-foreground empty:hidden">
        {!connected ? (
          <T>Offline · Updates uncertain. This is the last known state.</T>
        ) : responsiveness.delayed ? (
          <T>Display delayed</T>
        ) : null}
      </div>
    </header>
  );
}

function PathStep(props: { node: WorkNode; current: boolean; onFocus: (key: string) => void }) {
  const { node } = props;
  return (
    <Button
      size="micro"
      variant="ghost"
      aria-current={props.current ? "location" : undefined}
      onClick={() => props.onFocus(node.key)}
    >
      <span dir="auto" className="max-w-40 truncate">
        {node.title}
      </span>
    </Button>
  );
}

function PathNav({
  snapshot,
  onFocus,
}: {
  snapshot: WorkSnapshot;
  onFocus: (key: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { graph } = snapshot;
  const path = workPath(graph, snapshot.focusKey);
  // Work no record links to the request still leads back to it, without a line claiming a link.
  const request = path[0]?.key === graph.rootKey ? undefined : graph.nodes.get(graph.rootKey);
  if (request === undefined && path.length < 2) return null;
  return (
    <nav aria-label={gt`Path from the request`} className="min-w-0">
      <ol className="flex flex-wrap items-center gap-x-0.5 text-xs">
        {request === undefined ? null : (
          <li className="flex min-w-0 items-center gap-1 pr-1">
            <PathStep node={request} current={false} onFocus={onFocus} />
            <span className="text-2xs text-muted-foreground">
              · {m(WORK_RELATION_LABELS.unlinked)} ·
            </span>
          </li>
        )}
        {path.map((node, index) => (
          <li key={node.key} className="flex min-w-0 items-center gap-0.5">
            {index > 0 ? (
              <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            ) : null}
            <PathStep node={node} current={index === path.length - 1} onFocus={onFocus} />
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** Arrow keys walk the cards of a level, Enter opens one, and Escape goes back up the path. */
function moveBetweenCards(event: KeyboardEvent<HTMLElement>, goUp: () => boolean) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const cards = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-work-card]")];
  const index = cards.findIndex((card) => card === event.target);
  if (index === -1) return;
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (step !== undefined) {
    cards[Math.min(cards.length - 1, Math.max(0, index + step))]?.focus();
    event.preventDefault();
  } else if (event.key === "Escape" && goUp()) {
    event.preventDefault();
    event.stopPropagation();
  }
}

export function WorkView(props: WorkViewProps) {
  const { snapshot } = props;
  const { graph, focusKey } = snapshot;
  const gt = useGT();
  const [lens, setLens] = useState<WorkLens>("graph");
  const [wide, setWide] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [page, setPage] = useState<{ readonly focusKey: string; readonly page: number } | null>(
    null,
  );
  const measure = (node: HTMLElement | null) => {
    setRoot(node);
    if (node === null) return;
    return observeResize(node, (entries) => {
      const width = entries.at(-1)?.contentRect.width;
      if (width !== undefined) setWide(width >= WIDE_PX);
    });
  };
  const focus = graph.nodes.get(focusKey);
  const levelKey = workLevelKey(graph, focusKey);
  const { assignments } = workLevel(graph, levelKey);
  // The page follows the selection until the viewer turns it.
  const shownPage =
    page?.focusKey === focusKey
      ? page.page
      : assignments.includes(focusKey)
        ? pageShowing(assignments, focusKey, WORK_PAGE_SIZE)
        : 0;
  const solo = graph.nodes.size === 1;

  const focusCard = (key: string) =>
    root?.ownerDocument.defaultView?.requestAnimationFrame(() =>
      root.ownerDocument.getElementById(workCardId(key))?.focus(),
    );
  const select = (key: string) => {
    setPage(null);
    setInspecting(true);
    props.onFocus(key);
  };
  const selectAndShow = (key: string) => {
    select(key);
    if (lens === "history") setLens("graph");
    focusCard(key);
  };
  const goUp = () => {
    const returnKey = workReturnKey(graph, focusKey);
    if (returnKey === null) return false;
    selectAndShow(returnKey);
    return true;
  };

  const inspector = (node: WorkNode, onReturn: (() => void) | undefined) => (
    <WorkInspector
      graph={graph}
      node={node}
      reading={snapshot.readings.get(node.key)}
      connected={snapshot.connected}
      host={props.host}
      diagnostics={props.diagnostics}
      onSelect={selectAndShow}
      onOpenThread={props.onOpenThread}
      onReturn={onReturn}
      onOpenEnvironmentDiagnostics={props.onOpenEnvironmentDiagnostics}
    />
  );
  const beside = wide && lens !== "history";
  const inline =
    focus !== undefined && !beside && (inspecting || solo) ? (
      <div className="pt-2">
        {inspector(
          focus,
          solo
            ? undefined
            : () => {
                setInspecting(false);
                focusCard(focus.key);
              },
        )}
      </div>
    ) : null;
  const canvas = {
    graph,
    readings: snapshot.readings,
    focusKey,
    page: shownPage,
    onPage: (next: number) => setPage({ focusKey, page: next }),
    onSelect: (key: string) => {
      select(key);
      focusCard(key);
    },
    inspector: inline,
  };

  return (
    <WorkNowContext value={snapshot.hostNowMs}>
      <div ref={measure} className="flex min-w-0 flex-col gap-3 p-3">
        <RequestHeader snapshot={snapshot} onOpenThread={props.onOpenThread} />
        <SummaryStrip snapshot={snapshot} onFocus={selectAndShow} />
        <WorkAttention snapshot={snapshot} onFocus={selectAndShow} />
        {snapshot.family === "failed" ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <T>Some agents could not be loaded, so their state is unknown.</T>
            <Button size="xs" variant="outline" onClick={props.onRetryFamily}>
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            aria-label={gt`Work view`}
            value={[lens]}
            onValueChange={([next]) => next !== undefined && setLens(next as WorkLens)}
          >
            <ToggleGroupItem value="graph">
              <T>Graph</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="timeline">
              <T>Timeline</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="history">
              <T>History</T>
            </ToggleGroupItem>
          </ToggleGroup>
          {props.workflow}
        </div>
        <PathNav snapshot={snapshot} onFocus={selectAndShow} />
        <div
          className={cn(
            "grid min-w-0 items-start gap-3",
            beside && "grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)]",
          )}
        >
          <div className="flex min-w-0 flex-col gap-3">
            {lens === "history" ? null : (
              <div onKeyDown={(event) => moveBetweenCards(event, goUp)}>
                {lens === "graph" ? (
                  <WorkGraphCanvas {...canvas} />
                ) : (
                  <WorkTimeline {...canvas} records={snapshot.records} />
                )}
              </div>
            )}
            <WorkHistory
              graph={graph}
              records={snapshot.records}
              focusKey={focusKey}
              histories={snapshot.histories}
              onLocate={selectAndShow}
              onOpenThread={props.onOpenThread}
              onLoadEarlier={props.onLoadEarlier}
            />
          </div>
          {beside && focus !== undefined ? inspector(focus, undefined) : null}
        </div>
        {graph.unlinkedKeys.length > 0 ? (
          <p className="text-2xs text-muted-foreground">
            {gt`${plural(
              { count: graph.unlinkedKeys.length },
              {
                one: part`${{ count: graph.unlinkedKeys.length }} item has no recorded parent. Find it in History under All work.`,
                other: part`${{ count: graph.unlinkedKeys.length }} items have no recorded parent. Find them in History under All work.`,
              },
            )}`}
          </p>
        ) : null}
      </div>
    </WorkNowContext>
  );
}

function WorkAttention(props: { snapshot: WorkSnapshot; onFocus: (key: string) => void }) {
  return <AttentionList {...props} entries={useAttention(props.snapshot)} />;
}
