// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Team Room defers gt-react translations until post-release
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcQueryAtomFamily,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  workflowReferenceThreadId,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { equals } from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";
import { AlertTriangleIcon, ChevronRightIcon, HashIcon, SendIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { WorkflowInbox } from "../workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../workflows/workflowPane.logic";
import { WorkflowRunTrack } from "../workflows/WorkflowRunProgress";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import * as Room from "./jeonguTeamRoom.logic";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type OpenLens = (next: Room.ProjectBotLens, runId?: string) => void;
const runLink = (env: EnvironmentId, run?: string) => (
  <Link to="/workflows" search={run ? { env, run } : { env }} />
);
const fmtTok = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);
const IDLE_COMP = { text: "", sending: false, err: null as string | null };
// The shared workflowRun refresh trigger restarts unlisted reads on every live snapshot.
const roomRun = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "team-room:run",
  tag: WS_METHODS.workflowsGet,
  staleTimeMs: 0,
  isFinal: (d) => d.run.endedAt !== null,
});
const roomRunsByIdsAtom = Atom.family(([environmentId, ...ids]: [EnvironmentId, ...string[]]) => {
  const queries = ids.map((runId) => roomRun({ environmentId, input: { runId } }));
  return Atom.make((get) => {
    const authoritative = new Map<string, WorkflowRunDetail>();
    for (const query of queries) {
      const detail = AsyncResult.getOrElse(get(query), () => null);
      if (detail) authoritative.set(detail.run.runId, detail);
    }
    return { queries, authoritative };
  });
});
const roomPageQuery = (environmentId: EnvironmentId, tag: string, cursor?: string) =>
  serverEnvironment.workflowsListByTag({
    environmentId,
    input: cursor ? { tag, cursor, limit: 25 } : { tag, limit: 25 },
  });
type HistoryGoal = { through: string; visibleAtClick?: ReadonlySet<string> };
const roomPagesAtom = Atom.family(
  ([environmentId, tag, goal]: [EnvironmentId, string, HistoryGoal | undefined]) =>
    Atom.make((get) => {
      const queries = [];
      const pages = [];
      const seen = new Set<string>();
      const visible = goal?.visibleAtClick;
      let cursor: string | undefined;
      let reached = false;
      // Insertions move page boundaries. Follow the current cursors to the oldest displayed run.
      while (true) {
        const query = roomPageQuery(environmentId, tag, cursor);
        queries.push(query);
        const result = get(query);
        if (result._tag !== "Success") return { queries, pages, merged: null, blocked: query };
        const page = result.value;
        pages.push(page);
        if (!goal || !page.nextCursor) break;
        const index = page.runs.findIndex((r) => r.runId === goal.through);
        reached ||= index >= 0;
        if (reached && (!visible || page.runs.slice(index + 1).some((r) => !visible.has(r.runId))))
          break;
        cursor = page.nextCursor;
        if (seen.has(cursor)) return { queries, pages, merged: null, blocked: query };
        seen.add(cursor);
      }
      const merged = Room.mergeTaggedPages(pages, visible ? undefined : goal?.through);
      return { queries, pages, merged, blocked: null };
    }),
);
const LENSES: ReadonlyArray<readonly [Room.ProjectBotLens, string]> = [
  ["room", "Room"],
  ["needs-you", "Needs You"],
  ["board", "Board"],
];
const ErrBar = (p: { err: string; onRetry: () => void }) => (
  <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
    <span>{p.err}</span>
    <Button size="xs" variant="outline" onClick={p.onRetry}>
      Retry
    </Button>
  </div>
);

function RunCard(p: {
  envId: EnvironmentId;
  run: WorkflowRun;
  node: WorkflowRunNode | undefined;
  hasQ: boolean;
}) {
  return (
    <article className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="truncate text-sm font-medium">{p.run.title}</span>
        <div className="flex items-center gap-2">
          {p.node && <WorkflowRunTrack node={p.node} />}
          <Badge variant={p.hasQ || p.run.status === "paused" ? "warning" : "outline"}>
            {p.run.status}
          </Badge>
          <Button size="xs" variant="outline" render={runLink(p.envId, p.run.runId)}>
            {p.hasQ ? "Answer" : "Open run"}
          </Button>
        </div>
      </div>
      {p.run.promptSummary && (
        <p className="line-clamp-3 text-xs text-muted-foreground">{p.run.promptSummary}</p>
      )}
      {p.run.detail && <p className="truncate text-xs text-muted-foreground">{p.run.detail}</p>}
    </article>
  );
}
function TimelineRows(p: {
  envId: EnvironmentId;
  items: ReadonlyArray<Room.RoomTimelineItem>;
  nodes: ReadonlyMap<string, WorkflowRunNode>;
  qs: ReadonlyArray<WorkflowQuestion>;
}) {
  const qIds = new Set(p.qs.map((q) => q.runId));
  return (
    <>
      {p.items.map((it) =>
        it.kind === "rollover" ? (
          <div key={it.key} className="flex items-center gap-2 py-1 text-2xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            <span>{`Context rollover · Epoch ${it.marker.epoch} · ${fmtTok(it.marker.triggerTokens)} / ${fmtTok(it.marker.thresholdTokens)}`}</span>
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : (
          <RunCard
            key={it.key}
            envId={p.envId}
            run={it.run}
            node={p.nodes.get(it.run.runId)}
            hasQ={qIds.has(it.run.runId)}
          />
        ),
      )}
    </>
  );
}

function ProjectInbox({
  member: { environmentId, workspaceRoot },
  initialRun,
  pausedRuns,
  onLens,
}: {
  member: Member;
  initialRun: string | undefined;
  pausedRuns: ReadonlyArray<WorkflowRun>;
  onLens: OpenLens;
}) {
  const navigate = useNavigate();
  // A repeated sidebar link reloads the same history entry. Reselect without remounting drafts.
  const loadedAt = useRouterState({ select: (s) => s.loadedAt });
  const initial = {
    loadedAt,
    initialRun,
    runId: initialRun ?? null,
    runOpen: false,
    tab: null as WorkflowPaneTab | null,
  };
  const [view, setView] = useState(initial);
  if (view.loadedAt !== loadedAt || view.initialRun !== initialRun) setView(initial);
  const openRun = (runId: string) => onLens("needs-you", runId);
  const show = (runId: string, tab: WorkflowPaneTab) => setView((v) => ({ ...v, runId, tab }));
  return (
    <>
      {pausedRuns.length > 0 && (
        <section
          aria-label="Paused runs"
          className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-warning/5 px-4 py-1.5"
        >
          <Badge variant="warning">{pausedRuns.length} paused</Badge>
          {pausedRuns.map((run) => (
            <Button
              key={run.runId}
              size="xs"
              variant="outline"
              title={run.title || run.runId}
              onClick={() => openRun(run.runId)}
            >
              <span className="max-w-44 truncate">{run.title || run.workflow}</span>
            </Button>
          ))}
        </section>
      )}
      <WorkflowInbox
        environmentId={environmentId}
        workspaceRoot={workspaceRoot}
        scope="needs-you"
        selectedRunId={view.runId}
        selectedRunNonce={loadedAt}
        runOpen={view.runOpen}
        shownTab={view.tab}
        onOpenRunDetail={(runId) => setView((v) => ({ ...v, runId, runOpen: true }))}
        onCloseRunDetail={() => setView((v) => ({ ...v, runOpen: false }))}
        onOpenRun={openRun}
        onOpenReference={(runId, ref) => {
          const thread = workflowReferenceThreadId(ref);
          show(runId, thread === null ? { kind: ref.kind, key: ref.key } : { thread });
        }}
        onOpenThread={(runId, t) =>
          show(runId, { thread: t.threadId, ...(t.environmentId ? { env: t.environmentId } : {}) })
        }
        onCloseLinked={() => setView((v) => ({ ...v, tab: null }))}
        onOpenDefinitions={() =>
          void navigate({ to: "/workflows", search: { env: environmentId, definitions: true } })
        }
      />
    </>
  );
}

function ProjectBoardCard({
  run,
  node,
  environmentId,
  onLens,
}: {
  run: WorkflowRun;
  node: WorkflowRunNode | undefined;
  environmentId: EnvironmentId;
  onLens?: OpenLens | undefined;
}) {
  const question = onLens && node?.questions[0];
  const step = run.progress?.step;
  const card = (
    <>
      <span className="line-clamp-2 text-sm font-medium break-words">
        {run.title || run.workflow}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Badge variant={onLens ? "warning" : "outline"}>
          {run.status.charAt(0).toUpperCase() + run.status.slice(1)}
        </Badge>
        {node && <WorkflowRunTrack node={node} />}
      </span>
      {question && (
        <span className="line-clamp-2 break-words">{Room.roomQuestionTitle(question)}</span>
      )}
      {(step || run.detail) && (
        <span className="line-clamp-2 break-words text-muted-foreground">
          {step ? `${step.name} · ${step.status}` : run.detail}
        </span>
      )}
      <span className="text-primary">{onLens ? "Open in Needs You" : "Open in Workflows"}</span>
    </>
  );
  const style =
    "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border bg-card p-3 text-left text-xs hover:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
  return onLens ? (
    <button type="button" className={style} onClick={() => onLens("needs-you", run.runId)}>
      {card}
    </button>
  ) : (
    <Link to="/workflows" search={{ env: environmentId, run: run.runId }} className={style}>
      {card}
    </Link>
  );
}

function TeamRoomBody({
  projectKey,
  member,
  lens,
  initialRun,
  onLens,
}: {
  projectKey: string;
  member: Member;
  lens: Room.ProjectBotLens;
  initialRun: string | undefined;
  onLens: OpenLens;
}) {
  const { environmentId, id: projectId, workspaceRoot } = member;
  const tag = Room.roomTagForWorkspace(workspaceRoot);
  const registry = useContext(RegistryContext);
  const [comp, setComp] = useState(IDLE_COMP);
  const [goal, setGoal] = useState<HistoryGoal>();
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const startCmd = useAtomCommand(serverEnvironment.startWorkflowRun, { reportFailure: false });
  const live = serverEnvironment.workflowsLive({ environmentId, input: {} });
  const { data: snapshot } = useEnvironmentQuery(live);
  const {
    queries: pageQueries,
    pages,
    merged,
    blocked,
  } = useAtomValue(roomPagesAtom([environmentId, tag, goal]));
  const { error, isPending, refresh } = useEnvironmentQuery(blocked);
  const [track, setTrack] = useState({ ld: snapshot, data: merged, retired: new Set<string>() });
  const data = merged ?? track.data;
  const through = merged?.runs.at(-1)?.runId;
  if (goal && through && (goal.visibleAtClick || through !== goal.through)) setGoal({ through });
  const root = normPath(workspaceRoot);
  const inScope = (t: string) =>
    (t.startsWith("room:") && normPath(t.slice(5)) === root) ||
    (t.startsWith("project:") && normPath(t.slice(8)) === root);
  const relevant = (d: NonNullable<typeof snapshot>) => {
    const ids = new Set(data?.runs.map((r) => r.runId));
    for (const r of d.runs) if (r.tags?.some(inScope)) ids.add(r.runId);
    const matches = ({ runId }: { runId: string }) => ids.has(runId);
    return [d.runs.filter(matches), d.questions.filter(matches), d.unlisted];
  };
  const ld =
    snapshot &&
    snapshot !== track.ld &&
    (!track.ld || !equals(relevant(snapshot), relevant(track.ld)))
      ? snapshot
      : track.ld;
  if (ld !== track.ld || data !== track.data) {
    const gone = new Set([...track.retired, ...(track.ld?.runs ?? []).map((r) => r.runId)]);
    for (const r of ld?.runs ?? []) gone.delete(r.runId);
    const retired = new Set(
      data?.runs.filter((r) => !r.endedAt && gone.has(r.runId)).map((r) => r.runId),
    );
    setTrack({ ld, data, retired });
  }
  const opts = { retiredLiveIds: track.retired };
  const pre = Room.mergeRoomRunsWithLive(data, ld, workspaceRoot, opts);
  const ids = pre.staleRunIds.toSorted();
  const { queries, authoritative } = useAtomValue(roomRunsByIdsAtom([environmentId, ...ids]));
  const room = authoritative.size
    ? Room.mergeRoomRunsWithLive(data, ld, workspaceRoot, { ...opts, authoritative })
    : pre;
  type Query = Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  const pending = useRef({ ld, data, checked: new Set<Query>(), queued: new Set<Query>() });
  const refreshRoom = useStableCallback((all = true) => {
    const prev = pending.current;
    const advanced = prev.ld !== null && prev.ld !== ld;
    const checked = prev.ld === ld && prev.data === data ? prev.checked : new Set<Query>();
    const queued = new Set<Query>();
    const read = (query: Query, stale = false) => {
      const requested = all || advanced || prev.queued.has(query);
      if (!requested && (!stale || checked.has(query))) return;
      if (registry.get(query).waiting) {
        if (requested) queued.add(query);
      } else {
        checked.add(query);
        registry.refresh(query);
      }
    };
    const liveIds = new Set(ld?.runs.map((r) => r.runId));
    pageQueries.forEach((q, i) => {
      const pg = pages[i];
      if (
        i === 0 ||
        !pg ||
        pg.questions.some((qs) => !liveIds.has(qs.runId)) ||
        pg.runs.some((r) => !r.endedAt && !liveIds.has(r.runId))
      ) {
        read(q);
      }
    });
    queries.forEach((q, i) => read(q, room.staleRunIds.includes(ids[i]!)));
    pending.current = { ld, data, checked, queued };
    return !queued.size;
  });
  useLiveRefresh(refreshRoom, { key: `team-room:${environmentId}:${tag}`, intervalMs: 15_000 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drain queued RPCs on settlement and recheck stale details once per page or live snapshot
  useEffect(() => {
    refreshRoom(false);
  });
  const scoped = scopeWorkflowsToWorkspace(ld?.runs ?? [], ld?.questions ?? [], workspaceRoot);
  const roomIds = new Set([...room.runs.map((r) => r.runId), ...room.staleRunIds]);
  const allRuns = [...room.runs, ...scoped.runs.filter((r) => !roomIds.has(r.runId))];
  const allQs = [...room.questions, ...scoped.questions.filter((q) => !roomIds.has(q.runId))];
  const holds = Room.summarizeRoomHolds(allRuns, allQs);
  const nodes = allWorkflowRunNodes(groupWorkflowRuns([], allRuns, allQs));
  const byId = new Map(nodes.map((n) => [n.run.runId, n]));
  const failure = blocked && !isPending && (
    <ErrBar err={error || "Could not load older runs."} onRetry={refresh} />
  );
  const pageError = pageQueries.length === 1 && failure;
  const olderFooter =
    pageQueries.length > 1 && failure
      ? failure
      : data?.nextCursor && (
          <Button
            size="xs"
            variant="outline"
            disabled={!through}
            onClick={() =>
              through && setGoal({ through, visibleAtClick: new Set(allRuns.map((r) => r.runId)) })
            }
            className="self-center"
          >
            {isPending ? "Loading…" : "Load older runs"}
          </Button>
        );
  const sendingRef = useRef(false);
  const keyRef = useRef("");
  const submit = async () => {
    const prompt = comp.text.trim();
    if (!prompt || sendingRef.current || !canStart) return;
    sendingRef.current = true;
    if (!keyRef.current) keyRef.current = randomUUID();
    setComp((c) => ({ ...c, sending: true, err: null }));
    const res = await startCmd({
      environmentId,
      input: { projectId, prompt, idempotencyKey: keyRef.current },
    });
    sendingRef.current = false;
    if (res._tag === "Failure") {
      const e = squashAtomCommandFailure(res);
      const err = e instanceof Error && e.message ? e.message : "Could not start room run.";
      return setComp((c) => ({ ...c, sending: false, err }));
    }
    keyRef.current = "";
    setComp(IDLE_COMP);
    refreshRoom();
  };
  if (lens === "needs-you") {
    // Tagged history can reach beyond the live inbox. Naming an older run loads it on demand.
    const listed = new Set(ld?.runs.map((r) => r.runId));
    const older = new Map<string, WorkflowQuestion>();
    for (const q of room.questions) {
      if (ld && !listed.has(q.runId) && !older.has(q.runId)) older.set(q.runId, q);
    }
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {pageError}
        {older.size > 0 && (
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b px-4 py-1.5">
            <span className="shrink-0 text-xs text-muted-foreground">Older questions</span>
            {[...older.values()].map((q) => (
              <Button
                key={q.runId}
                size="xs"
                variant="outline"
                onClick={() => onLens("needs-you", q.runId)}
              >
                <span className="max-w-44 truncate">{Room.roomQuestionTitle(q)}</span>
              </Button>
            ))}
          </div>
        )}
        <ProjectInbox
          member={member}
          initialRun={initialRun}
          pausedRuns={holds.pausedRuns}
          onLens={onLens}
        />
        {olderFooter}
      </div>
    );
  }
  if (lens === "board") {
    const { columns, ended } = Room.partitionProjectBoardColumns(allRuns, allQs);
    const cards = (runs: ReadonlyArray<WorkflowRun>, open?: OpenLens) =>
      runs.map((run) => (
        <ProjectBoardCard
          key={run.runId}
          run={run}
          environmentId={environmentId}
          node={byId.get(run.runId)}
          onLens={open}
        />
      ));
    return (
      <div className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {pageError}
        <div className="grid gap-3 @2xl:grid-cols-3">
          {columns.map(([title, xs]) => (
            <section key={title} className="flex min-w-0 flex-col gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {`${title} (${xs.length})`}
              </h2>
              {xs.length ? (
                cards(xs, title === "Working" ? undefined : onLens)
              ) : (
                <p className="text-xs text-muted-foreground">None.</p>
              )}
            </section>
          ))}
        </div>
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-xs font-semibold">Ended ({ended.length})</summary>
          <div className="mt-2 grid gap-3 @2xl:grid-cols-3">{cards(ended)}</div>
        </details>
        {olderFooter}
      </div>
    );
  }
  const items = Room.buildRoomTimeline(room.runs, room.rollovers);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
        {pageError}
        {items.length ? (
          <TimelineRows envId={environmentId} items={items} nodes={byId} qs={allQs} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {isPending && !data
              ? "Loading runs…"
              : "No Team Room mission runs yet. Post a prompt below to launch your project team."}
          </p>
        )}
        {olderFooter}
      </div>
      <div className="shrink-0 border-t px-4 py-3">
        {holds.holdText && (
          <ComposerBanner.Root detached variant="warning" role="alert" className="mb-2">
            <ComposerBanner.Row>
              <ComposerBanner.Icon>
                <AlertTriangleIcon />
              </ComposerBanner.Icon>
              <ComposerBanner.Content>
                <span className="truncate font-medium">{holds.holdText}</span>
              </ComposerBanner.Content>
              <ComposerBanner.Actions>
                <Button size="xs" variant="outline" onClick={() => onLens("needs-you")}>
                  Needs You
                </Button>
              </ComposerBanner.Actions>
            </ComposerBanner.Row>
          </ComposerBanner.Root>
        )}
        {comp.err && (
          <p role="alert" className="mb-2 text-xs text-destructive">
            {comp.err}{" "}
            <Link
              to="/bots/setup"
              search={{ project: projectKey, env: environmentId, root: workspaceRoot }}
              className="underline"
            >
              Open Setup
            </Link>
          </p>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            aria-label="Team Room prompt"
            placeholder="Start a Team Room mission run…"
            disabled={comp.sending}
            value={comp.text}
            onChange={(e) => {
              keyRef.current = "";
              setComp({ ...comp, text: e.target.value });
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
            rows={2}
            className="min-h-14 flex-1 resize-none"
          />
          <Button
            size="sm"
            disabled={!canStart || comp.sending || !comp.text.trim()}
            onClick={() => void submit()}
          >
            <SendIcon className="size-3.5" />
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

export function JeonGuTeamRoomView(p: {
  readonly projectKey: string;
  readonly displayName: string;
  readonly members: ReadonlyArray<Member>;
  readonly lens: Room.ProjectBotLens;
  readonly onCheckout: (member: Member) => void;
  readonly onLens: OpenLens;
  readonly initialRun?: string | undefined;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
}) {
  const [sidebar, { presentationById }] = [useSidebar(), useEnvironments()];
  const keyOf = (m: Member) => `${m.environmentId}\0${normPath(m.workspaceRoot)}`;
  const pinnedKey =
    p.initialEnv && p.initialRoot ? `${p.initialEnv}\0${normPath(p.initialRoot)}` : null;
  const activeKey = pinnedKey ?? (p.members[0] ? keyOf(p.members[0]) : null);
  const member = p.members.find((m) => keyOf(m) === activeKey) ?? null;
  const labelOf = (m: Member) =>
    `${presentationById.get(m.environmentId)?.entry.target.label ?? m.environmentId} · ${m.workspaceRoot}`;
  const showPicker = p.members.length > 1 || (p.members.length > 0 && !member);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <HashIcon className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">{p.displayName}</h1>
        <Button className="ms-auto shrink-0" size="xs" variant="ghost" render={<Link to="/bots" />}>
          All Bots
        </Button>
        <Button
          className="shrink-0"
          size="xs"
          variant="outline"
          render={
            <Link
              to="/bots/setup"
              search={
                member
                  ? { project: p.projectKey, env: member.environmentId, root: member.workspaceRoot }
                  : { project: p.projectKey }
              }
            />
          }
        >
          Edit
        </Button>
      </WorkspacePageHeader>
      <div className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-muted/15 px-4 py-1.5">
        {LENSES.map(([l, label]) => (
          <Button
            key={l}
            size="xs"
            variant={p.lens === l ? "secondary" : "ghost"}
            aria-pressed={p.lens === l}
            onClick={() => p.onLens(l)}
          >
            {label}
          </Button>
        ))}
        {showPicker && activeKey && (
          <Select
            value={activeKey}
            onValueChange={(v) => {
              const next = p.members.find((m) => keyOf(m) === v);
              if (next) p.onCheckout(next);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-44 min-w-0 sm:max-w-60"
              aria-label="Checkout"
            >
              <SelectValue>{member ? labelOf(member) : "Disconnected checkout"}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {p.members.map((m) => (
                <SelectItem key={keyOf(m)} value={keyOf(m)}>
                  {labelOf(m)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </div>
      {member ? (
        <TeamRoomBody
          key={`${keyOf(member)}:${member.id}`}
          projectKey={p.projectKey}
          member={member}
          lens={p.lens}
          initialRun={p.initialRun}
          onLens={p.onLens}
        />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">
          The selected workspace checkout is not currently active.
        </p>
      )}
    </SidebarInset>
  );
}
