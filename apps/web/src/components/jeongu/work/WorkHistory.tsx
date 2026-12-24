import {
  pageOf,
  pageShowing,
  workBranch,
  type WorkGraph,
  type WorkNode,
} from "@t3tools/client-runtime/work/graph";
import {
  earlierWorkPages,
  newestFirst,
  searchWorkRecords,
  WORK_RECORD_LABELS,
  type EarlierWorkPage,
  type WorkRecord,
} from "@t3tools/client-runtime/work/records";
import type { ThreadHistoryMeta } from "@t3tools/client-runtime/state/threads";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChevronDownIcon, SearchIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { WorkPager } from "./WorkGraphCanvas";
import { agentName, useWorkTime } from "./workPresentation";

const RECORDS_PER_PAGE = 8;

type WorkHistoryScope = "branch" | "agent" | "all";

interface WorkHistoryProps {
  readonly graph: WorkGraph;
  readonly records: ReadonlyArray<WorkRecord>;
  readonly focusKey: string;
  readonly histories: ReadonlyMap<ThreadId, ThreadHistoryMeta>;
  readonly onLocate: (nodeKey: string) => void;
  readonly onOpenThread: (node: WorkNode) => void;
  readonly onLoadEarlier: (input: EarlierWorkPage["input"]) => void;
}

function RecordRow(props: {
  readonly record: WorkRecord;
  readonly node: WorkNode | undefined;
  readonly open: boolean;
  readonly focused: boolean;
  readonly onToggle: () => void;
  readonly onLocate: (nodeKey: string) => void;
  readonly onOpenThread: (node: WorkNode) => void;
  readonly opensKey: string | null;
}) {
  const { record, node, open } = props;
  const gt = useGT();
  const m = useMessages();
  const formatTime = useWorkTime();
  const detailId = useId();
  const kind = m(WORK_RECORD_LABELS[record.kind]);
  const steers =
    record.state === "live" && (record.kind === "question" || record.kind === "approval");
  return (
    <li className="border-t border-border/50 first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={props.onToggle}
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-1 py-1.5 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="w-18 shrink-0 text-2xs leading-4 text-muted-foreground tabular-nums">
          {formatTime(record.atMs)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            dir="auto"
            className={cn(
              "wrap-break-word",
              open ? undefined : "line-clamp-2",
              record.state === "failed" && "text-destructive-foreground",
              record.superseded && "text-muted-foreground line-through",
            )}
          >
            {record.title}
          </span>
          <span className="truncate text-2xs text-muted-foreground">
            <bdi>{node?.title ?? gt`Unlinked work`}</bdi>
            {node && agentName(node) ? ` · ${agentName(node)}` : null}
            {` · ${kind}`}
            {record.superseded ? ` · ${gt`Superseded`}` : null}
          </span>
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("mt-0.5 size-3 shrink-0 text-muted-foreground", !open && "-rotate-90")}
        />
      </button>
      {open ? (
        <div id={detailId} className="mb-2 ml-20 flex flex-col gap-1.5 text-xs">
          {record.detail ? (
            <p dir="auto" className="max-h-56 overflow-y-auto wrap-break-word whitespace-pre-wrap">
              {record.detail}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-1.5">
            {node?.target ? (
              <Button size="xs" variant="outline" onClick={() => props.onOpenThread(node)}>
                {steers ? <T>Answer in the thread</T> : <T>Open thread</T>}
              </Button>
            ) : null}
            {props.opensKey !== null ? (
              <Button size="xs" variant="outline" onClick={() => props.onLocate(props.opensKey!)}>
                <T>Open assignment</T>
              </Button>
            ) : null}
            {node && !props.focused ? (
              <Button size="xs" variant="ghost" onClick={() => props.onLocate(node.key)}>
                <T>Locate on graph</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function WorkHistory(props: WorkHistoryProps) {
  const { graph, records, focusKey, histories } = props;
  const gt = useGT();
  const m = useMessages();
  const pagesId = useId();
  const [scope, setScope] = useState<WorkHistoryScope>("branch");
  const [query, setQuery] = useState("");
  const [oldestFirst, setOldestFirst] = useState(false);
  const [page, setPage] = useState(0);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [shownFocus, setShownFocus] = useState(focusKey);
  if (shownFocus !== focusKey) {
    setShownFocus(focusKey);
    setScope("branch");
    setPage(0);
    setOpenKey(null);
  }

  const focus = graph.nodes.get(focusKey);
  const branch = workBranch(graph, focusKey);
  const searching = query.trim() !== "";
  const members =
    searching || scope === "all"
      ? [...graph.nodes.values()]
      : scope === "agent" || focus === undefined
        ? branch.slice(0, 1)
        : branch;
  const memberKeys = new Set(members.map((node) => node.key));
  const latest = newestFirst(
    searchWorkRecords(graph, records, query, m).filter((record) => memberKeys.has(record.nodeKey)),
  );
  const rows = oldestFirst ? [...latest].reverse() : latest;
  const keys = rows.map((row) => row.key);
  // New records push rows down the list; the one being read keeps its page.
  const shownPage =
    openKey !== null && keys.includes(openKey)
      ? pageShowing(keys, openKey, RECORDS_PER_PAGE)
      : page;
  const visible = pageOf(keys, shownPage, RECORDS_PER_PAGE);
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));
  const goTo = (next: number) => {
    setOpenKey(null);
    setPage(next);
  };

  const threads = members.flatMap((node) =>
    node.target && node.target.linkedLabel === undefined ? [node.target.threadId] : [],
  );
  const unopened = threads.filter((threadId) => !histories.has(threadId)).length;
  const more = earlierWorkPages(members, histories);

  return (
    <section aria-label={gt`History`} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-medium">
          <T>History</T>
        </h3>
        <span className="text-2xs text-muted-foreground tabular-nums">
          {searching
            ? gt`${plural(
                { count: rows.length },
                {
                  one: part`${{ count: rows.length }} match`,
                  other: part`${{ count: rows.length }} matches`,
                },
              )}`
            : gt`${plural(
                { count: rows.length },
                {
                  one: part`${{ count: rows.length }} loaded record`,
                  other: part`${{ count: rows.length }} loaded records`,
                },
              )}`}
        </span>
        <div className="ml-auto w-full max-w-56">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              size="sm"
              value={query}
              placeholder={gt`Search loaded records`}
              aria-label={gt`Search loaded records`}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                goTo(0);
              }}
            />
          </InputGroup>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {searching ? (
          <span className="text-2xs text-muted-foreground">
            <T>Searching every loaded record of this request</T>
          </span>
        ) : (
          <ToggleGroup
            aria-label={gt`Which records to show`}
            value={[scope === "agent" && branch.length <= 1 ? "branch" : scope]}
            onValueChange={([next]) => {
              if (next === undefined) return;
              setScope(next as WorkHistoryScope);
              goTo(0);
            }}
          >
            {branch.length > 1 ? (
              <ToggleGroupItem value="branch">
                <T>Whole branch</T>
              </ToggleGroupItem>
            ) : null}
            <ToggleGroupItem value={branch.length > 1 ? "agent" : "branch"}>
              {branch.length > 1 ? <T>Lead only</T> : <T>This agent</T>}
            </ToggleGroupItem>
            <ToggleGroupItem value="all">
              <T>All work</T>
            </ToggleGroupItem>
          </ToggleGroup>
        )}
        <div className="ml-auto">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setOldestFirst(!oldestFirst);
              goTo(0);
            }}
          >
            {oldestFirst ? <T>Earliest first</T> : <T>Latest first</T>}
          </Button>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="py-3 text-xs text-muted-foreground">
          {searching ? <T>No loaded record matches.</T> : <T>No records loaded here yet.</T>}
        </p>
      ) : (
        <ol className="flex flex-col">
          {visible.keys.map((key) => {
            const record = rowsByKey.get(key)!;
            const opens = record.opensThreadId === null ? null : `thread:${record.opensThreadId}`;
            return (
              <RecordRow
                key={key}
                record={record}
                node={graph.nodes.get(record.nodeKey)}
                open={openKey === key}
                focused={record.nodeKey === focusKey}
                onToggle={() => {
                  setPage(visible.page);
                  setOpenKey(openKey === key ? null : key);
                }}
                onLocate={props.onLocate}
                onOpenThread={props.onOpenThread}
                opensKey={opens !== null && graph.nodes.has(opens) ? opens : null}
              />
            );
          })}
        </ol>
      )}
      <WorkPager
        {...visible}
        shown={visible.keys.length}
        label={<T>Records</T>}
        previousLabel={gt`Previous records`}
        nextLabel={gt`Next records`}
        onPage={goTo}
      />
      <div className="flex flex-col gap-1.5 text-2xs text-muted-foreground empty:hidden">
        {more.map(({ node, input, loading, error }) => (
          <div key={node.key} className="flex flex-wrap items-center gap-2">
            <span id={`${pagesId}-${node.key}`} className="min-w-0 wrap-break-word">
              {more.length > 1 ? (
                <>
                  <bdi className="font-medium">{node.title}</bdi>
                  {" · "}
                </>
              ) : null}
              {error ?? <T>Earlier records of this agent are not loaded.</T>}
            </span>
            <Button
              size="xs"
              variant="outline"
              aria-describedby={`${pagesId}-${node.key}`}
              disabled={loading}
              onClick={() => props.onLoadEarlier(input)}
            >
              {loading ? <T>Loading…</T> : <T>Load earlier records</T>}
            </Button>
          </div>
        ))}
        {unopened > 0 ? (
          <span>
            {gt`${plural(
              { count: unopened },
              {
                one: part`${{ count: unopened }} agent shows only its summary. Open it to load its records.`,
                other: part`${{ count: unopened }} agents show only their summaries. Open one to load its records.`,
              },
            )}`}
          </span>
        ) : null}
      </div>
    </section>
  );
}
