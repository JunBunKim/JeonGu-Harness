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
import { roomDraftKey } from "@t3tools/client-runtime/state/jeongu-drafts";
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  WorkflowQuestion,
  WorkflowOpenQuestion,
  WorkflowRun,
  WorkflowRunDetail,
} from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { AlertTriangleIcon, ChevronRightIcon, SendIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import type { Bot } from "../team/team.logic";
import { useProjectTeamQuery } from "../team/useProjectTeams";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import * as Review from "../workflows/reviewCard.logic";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import { WorkflowInbox } from "../workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../workflows/workflowPane.logic";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { scopeWorkflowsToWorkspace } from "./jeonguBotsHome.logic";
import { clearSidebarAutoTuck, useJeonGuPanel } from "./jeonguPanelCoordination";
import { BotTeamStatus } from "./JeonGuBotTeamStatus";
import { JeonGuCheckoutPicker } from "./JeonGuCheckoutPicker";
import { JeonGuRightPanel } from "./JeonGuRightPanel";
import {
  JeonGuDetailsAnchor,
  JeonGuDetailsButton,
  JeonGuDetailsDock,
  JeonGuWorkspaceDetailsCard,
  useJeonGuDetails,
} from "./JeonGuWorkspaceDetailsCard";
import { checkoutKey, resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";
import { assignedBot, ReadyCard, RunCard, TeamHeading } from "./JeonGuTeamRoomCards";
import * as Room from "./jeonguTeamRoom.logic";
import { roomDrafts, useJeonGuDraft } from "./useJeonGuDrafts";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type OpenLens = (next: Room.ProjectBotLens, runId?: string) => void;
const runLink = (env: EnvironmentId, run?: string) => (
  <Link to="/workflows" search={run ? { env, run } : { env }} />
);
const fmtTok = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);
const IDLE_COMP = { sending: false, err: null as string | null };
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

type Target = { runId: string; ask: string | undefined; id?: string; nonce: number };
const askKey = (q: WorkflowOpenQuestion) => JSON.stringify([q.name, q.askedAt, q.askingId]);

function TimelineRows(p: {
  items: ReadonlyArray<Room.RoomTimelineItem>;
  card: (run: WorkflowRun) => ReactNode;
}) {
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
          p.card(it.run)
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
  onSelect,
  selected,
}: {
  onSelect: () => void;
  selected: boolean;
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
      </span>
      {question && (
        <span className="line-clamp-2 break-words">{Room.roomQuestionTitle(question)}</span>
      )}
      {(step || run.detail) && (
        <span className="line-clamp-2 break-words text-muted-foreground">
          {step ? `${step.name} · ${step.status}` : run.detail}
        </span>
      )}
    </>
  );
  const style =
    "flex w-full cursor-pointer flex-col gap-1.5 text-left text-xs after:absolute after:inset-0";
  return (
    <article
      aria-current={selected}
      className="relative space-y-2 rounded-lg border bg-card p-3 hover:border-primary/50 aria-current:border-primary"
    >
      <button type="button" className={style} onClick={onSelect}>
        {card}
      </button>
      <div className="relative w-fit">{runAction(run, environmentId, onLens)}</div>
    </article>
  );
}

const runAction = (run: WorkflowRun, env: EnvironmentId, open?: OpenLens) =>
  open ? (
    <Button size="xs" onClick={() => open("needs-you", run.runId)}>
      Review &amp; Decide
    </Button>
  ) : (
    <Button size="xs" variant="outline" render={runLink(env, run.runId)}>
      Open in Workflows
    </Button>
  );

function TeamRoomBody({
  projectKey,
  panel,
  details,
  header,
  member,
  lens,
  initialRun,
  onLens,
}: {
  projectKey: string;
  panel: ReturnType<typeof useJeonGuPanel>;
  details: ReturnType<typeof useJeonGuDetails>;
  header: (bots: Bot[], card: ReactNode) => ReactNode;
  member: Member;
  lens: Room.ProjectBotLens;
  initialRun: string | undefined;
  onLens: OpenLens;
}) {
  const { environmentId, id: projectId, workspaceRoot } = member;
  const tag = Room.roomTagForWorkspace(workspaceRoot);
  const registry = useContext(RegistryContext);
  const draftKey = roomDraftKey({ environmentId, projectId, workspaceRoot });
  const { text } = useJeonGuDraft(roomDrafts, draftKey);
  const [comp, setComp] = useState(IDLE_COMP);
  const [goal, setGoal] = useState<HistoryGoal>();
  const accepted = useEnvironmentQuery(
    lens === "room" ? serverEnvironment.botTeam({ environmentId, input: { projectId } }) : null,
  );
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
    (!track.ld || !Equal.equals(relevant(snapshot), relevant(track.ld)))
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
  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || sendingRef.current || !canStart) return;
    sendingRef.current = true;
    const idempotencyKey = roomDrafts.startSend(draftKey);
    setComp({ sending: true, err: null });
    const res = await startCmd({
      environmentId,
      input: { projectId, prompt, idempotencyKey },
    });
    sendingRef.current = false;
    if (res._tag === "Failure") {
      const e = squashAtomCommandFailure(res);
      const err = e instanceof Error && e.message ? e.message : "Could not start room run.";
      accepted.refresh();
      return setComp({ sending: false, err });
    }
    roomDrafts.finishSend(draftKey, idempotencyKey);
    setComp(IDLE_COMP);
    refreshRoom();
  };
  const team = useProjectTeamQuery({ environmentId, cwd: workspaceRoot });
  const bots = team.members.flatMap((m) => (m.kind === "bot" ? [m.bot] : []));
  const unreadable = team.members.flatMap((m) => (m.kind === "problem" ? [m.file] : []));
  const teamError =
    team.error ?? (unreadable.length ? `Profile unreadable: ${unreadable.join(", ")}` : null);
  const { isReviewCoverageInvalidated: stale } = useLiveReviewCoverage(environmentId);
  const [target, setTarget] = useState<Target>();
  const current = target && byId.get(target.runId);
  const asks = current?.questions;
  const question =
    asks?.find((q) => askKey(q) === target?.ask) ??
    asks?.find((q) => Review.parseReviewCardData(q.request)?.items.length) ??
    asks?.[0];
  const select = ({ runId }: WorkflowRun, preview?: WorkflowOpenQuestion, id?: string) => {
    const nonce = (target?.nonce ?? 0) + 1;
    const ask = preview && askKey(preview);
    setTarget({ runId, nonce, ask, ...(id && { id }) });
    if (preview || !panel.open) panel.onTabChange("preview");
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const append = (added: string) => {
    if (sendingRef.current) return;
    roomDrafts.edit(draftKey, [text.trimEnd(), added].filter(Boolean).join(" "));
    input.current?.focus();
  };
  const { measure, open, activeTab, onTabChange, onClose, containerWidth } = panel;
  const inbox = lens === "needs-you";
  const measureStage = (el: HTMLDivElement | null) => (el ? measure(el) : undefined);
  const card = (
    <JeonGuWorkspaceDetailsCard
      status="resolved"
      environmentId={environmentId}
      project={{ id: projectId, root: workspaceRoot }}
      cwd={workspaceRoot}
      preferred={[bots.find((b) => b.primary)?.model ?? null]}
    />
  );
  const stage = (body: ReactNode) => (
    <>
      {header(bots, card)}
      <div ref={inbox ? undefined : measureStage} className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <JeonGuDetailsAnchor onChange={details.setAnchor} />
          {body}
        </div>
        {details.docked && <JeonGuDetailsDock>{card}</JeonGuDetailsDock>}
        {!inbox && (
          <JeonGuRightPanel
            open={open}
            activeTab={activeTab}
            onTabChange={onTabChange}
            onClose={onClose}
            containerWidth={containerWidth}
            environmentId={environmentId}
            workspaceRoot={workspaceRoot}
            projectId={member.id}
            runId={current?.run.runId ?? null}
            botId={current ? assignedBot(current.run) || null : null}
            question={question ?? null}
            {...(current &&
              (question || current.run.status === "paused") && {
                onOpenDecide: () => onLens("needs-you", current.run.runId),
              })}
            itemRequest={question && target?.ask === askKey(question) ? target : null}
            {...(lens === "room" &&
              !comp.sending && { onTagItem: (label: string) => append(`[item: ${label}] `) })}
          />
        )}
      </div>
    </>
  );
  if (lens === "needs-you") {
    // Tagged history can reach beyond the live inbox. Naming an older run loads it on demand.
    const listed = new Set(ld?.runs.map((r) => r.runId));
    const older = new Map<string, WorkflowQuestion>();
    for (const q of room.questions) {
      if (ld && !listed.has(q.runId) && !older.has(q.runId)) older.set(q.runId, q);
    }
    return stage(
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
        {olderFooter && (
          <div className="flex shrink-0 justify-center border-t py-1.5">{olderFooter}</div>
        )}
      </div>,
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
          selected={current?.run.runId === run.runId}
          onSelect={() => select(run)}
        />
      ));
    return stage(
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
      </div>,
    );
  }
  const items = Room.buildRoomTimeline(room.runs, room.rollovers);
  const search = { project: projectKey, env: environmentId, root: workspaceRoot };
  const { sending } = comp;
  // Unknown while it loads: the server decides when a mission starts.
  const acceptance = accepted.data?.verification.status;
  const setupLink = <Link to="/bots/setup" search={search} />;
  const chip = (text: string) => (
    <Button key={text} size="xs" variant="outline" disabled={sending} onClick={() => append(text)}>
      {text.trim()}
    </Button>
  );
  const mission = (run: WorkflowRun) => {
    const questions = byId.get(run.runId)?.questions ?? [];
    const decide = questions.length || run.status === "paused" ? onLens : undefined;
    const action = runAction(run, environmentId, decide);
    const selected = current?.run.runId === run.runId;
    const onSelect = (q?: WorkflowOpenQuestion, id?: string) => select(run, q, id);
    const props = { environmentId, run, questions, stale, selected, onSelect, action };
    return <RunCard key={run.runId} {...props} />;
  };
  return stage(
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
        {pageError}
        {teamError && <ErrBar err={teamError} onRetry={team.refresh} />}
        {items.length ? (
          <TimelineRows items={items} card={mission} />
        ) : isPending && !data ? (
          <p className="text-xs text-muted-foreground">Loading runs…</p>
        ) : (
          !pageError &&
          (bots.length > 0 || !teamError) &&
          !(team.isPending && team.members.length === 0) && (
            <ReadyCard
              bots={bots}
              chip={chip}
              setup={setupLink}
              unaccepted={acceptance === "none" || acceptance === "changed"}
            />
          )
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
        {comp.err ? (
          <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <span className="min-w-0 text-destructive wrap-anywhere">{comp.err}</span>
            <Button size="xs" variant="outline" render={setupLink}>
              Open Setup
            </Button>
          </div>
        ) : (
          bots.length > 0 &&
          (acceptance === "none" || acceptance === "changed") && (
            <div className="mb-2">
              <BotTeamStatus
                team={accepted}
                action={
                  <Button size="xs" variant="outline" render={setupLink}>
                    Review in Setup
                  </Button>
                }
              />
            </div>
          )
        )}
        {bots.length > 0 && (
          <div className="mb-2 flex items-center gap-1 overflow-x-auto text-xs">
            <span className="shrink-0 text-muted-foreground">Route @:</span>
            {bots.map((b) => chip(`@${b.id} `))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            ref={input}
            aria-label="Team Room prompt"
            placeholder="Start a Team Room mission run…"
            disabled={comp.sending}
            value={text}
            onChange={(e) => roomDrafts.edit(draftKey, e.target.value)}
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
            disabled={!canStart || comp.sending || !text.trim()}
            onClick={() => void submit()}
          >
            <SendIcon className="size-3.5" />
            Send
          </Button>
        </div>
      </div>
    </div>,
  );
}

export function JeonGuTeamRoomView(p: {
  readonly projectKey: string;
  readonly label: ProjectLabel;
  readonly members: ReadonlyArray<Member>;
  readonly lens: Room.ProjectBotLens;
  readonly onCheckout: (member: Member) => void;
  readonly onLens: OpenLens;
  readonly initialRun?: string | undefined;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
}) {
  const sidebar = useSidebar();
  const checkout = resolveSpecialistCheckout(p.members, p.initialEnv, p.initialRoot);
  const { member } = checkout;
  const { name, place } = p.label;
  const panel = useJeonGuPanel(false);
  const details = useJeonGuDetails(panel, p.lens !== "needs-you");
  const restore = () => {
    clearSidebarAutoTuck();
    sidebar.setOpen(true);
  };
  const toggle = () => (panel.open ? panel.onClose() : panel.onTabChange(panel.activeTab));
  const title = p.lens === "room" ? "Team Room" : p.lens === "board" ? "Board" : "Needs You";
  const header = (bots: Bot[], card: ReactNode) => (
    <>
      <WorkspacePageHeader
        electron={isElectron}
        className={cn("gap-2 border-b", place && "h-auto! max-h-none! py-1.5")}
      >
        {(!sidebar.open || panel.tucked) && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={restore}>
            <ChevronRightIcon className="size-3.5" />
            Sidebar
          </Button>
        )}
        <TeamHeading bots={bots} title={`${name} ${title}`} place={place} />
        <span className="flex-1" />
        <JeonGuDetailsButton {...details} fits={details.fits && member !== undefined}>
          {card}
        </JeonGuDetailsButton>
        {member && p.lens !== "needs-you" && (
          <Button size="xs" variant="outline" aria-pressed={panel.open} onClick={toggle}>
            Panel: {panel.open ? "ON" : "OFF"}
          </Button>
        )}
        <Button
          className="shrink-0"
          size="xs"
          variant="outline"
          render={
            <Link
              to="/bots/setup"
              search={{
                project: p.projectKey,
                env: member?.environmentId ?? p.initialEnv,
                root: member?.workspaceRoot ?? p.initialRoot,
              }}
            />
          }
        >
          Edit
        </Button>
      </WorkspacePageHeader>
      <div className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-muted/15 px-4 py-1.5 md:hidden">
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
      </div>
      <JeonGuCheckoutPicker
        label={p.label}
        members={p.members}
        checkout={checkout}
        onCheckout={p.onCheckout}
      />
    </>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {!member &&
        header([], <JeonGuWorkspaceDetailsCard status={checkout.status} environmentId={null} />)}
      {!member && <JeonGuDetailsAnchor onChange={details.setAnchor} />}
      {member ? (
        <TeamRoomBody
          key={`${checkoutKey(member)}:${member.id}`}
          header={header}
          panel={panel}
          details={details}
          projectKey={p.projectKey}
          member={member}
          lens={p.lens}
          initialRun={p.initialRun}
          onLens={p.onLens}
        />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">
          {checkout.status === "choose"
            ? "This project is open in more than one place. Choose a computer to see its team."
            : "The selected workspace checkout is not currently active."}
        </p>
      )}
    </SidebarInset>
  );
}
