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
import { scopeWorkflowsToWorkspace, type Bot } from "@t3tools/client-runtime/bot-team";
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  WorkflowQuestion,
  WorkflowOpenQuestion,
  WorkflowRun,
  WorkflowRunDetail,
} from "@t3tools/contracts/workflow";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type Msg, msg, T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, SendIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { projectFolderRef } from "../../projectFolderRef";
import { ComposerBanner } from "../chat/ComposerBanner";
import { useProjectTeamQuery } from "../team/useProjectTeams";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import * as Review from "../workflows/reviewCard.logic";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import { WorkflowInbox } from "../workflows/WorkflowInbox";
import type { WorkflowPaneTab } from "../workflows/workflowPane.logic";
import { BOARD_COLUMN_LABEL } from "./jeonguBotsHome.logic";
import type { BotPanelContext } from "./BotPanelTab";
import { type BotDetailsTools, BotWorkspaceShell } from "./BotWorkspaceShell";
import { BotTeamStatus } from "./JeonGuBotTeamStatus";
import { JeonGuCheckoutPicker } from "./JeonGuCheckoutPicker";
import { showBotRun } from "./jeonguPanelCoordination";
import { JeonGuWorkspaceDetailsCard } from "./JeonGuWorkspaceDetailsCard";
import { checkoutKey, resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";
import { assignedBot, ReadyCard, RUN_STATUS, RunCard, TeamHeading } from "./JeonGuTeamRoomCards";
import * as Room from "./jeonguTeamRoom.logic";
import { roomDrafts, useJeonGuDraft } from "./useJeonGuDrafts";

type Member = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type OpenLens = (next: Room.ProjectBotLens, runId?: string) => void;
const runLink = (env: EnvironmentId, run?: string) => (
  <Link to="/workflows" search={run ? { env, run } : { env }} />
);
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
const LENSES = [
  ["room", msg({ context: "short tab name for the Team Room" })`Room`],
  ["needs-you", msg({ context: "runs that wait for the user" })`Needs You`],
  ["board", msg({ context: "a board of the project's runs" })`Board`],
] as const;
const BOARD_STATUS = {
  ...RUN_STATUS,
  running: msg({ context: "workflow run status" })`Running`,
} as const;
const STEP_STATUS = new Map<string, string | Msg>([
  ["running", msg({ context: "workflow step status" })`running`],
  ["completed", msg({ context: "workflow step status" })`completed`],
  ["failed", msg({ context: "workflow step status" })`failed`],
]);
const ErrBar = (p: { err: string; onRetry: () => void }) => (
  <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
    <span>{p.err}</span>
    <Button size="xs" variant="outline" onClick={p.onRetry}>
      <T>Retry</T>
    </Button>
  </div>
);

type Target = { runId: string; ask: string | undefined; id?: string; nonce: number };
const askKey = (q: WorkflowOpenQuestion) => JSON.stringify([q.name, q.askedAt, q.askingId]);

function ProjectInbox({
  member: { environmentId, workspaceRoot },
  initialRun,
  pausedRuns,
  onShownRunChange,
  onLens,
}: {
  member: Member;
  initialRun: string | undefined;
  pausedRuns: ReadonlyArray<WorkflowRun>;
  onShownRunChange: (runId: string | null) => void;
  onLens: OpenLens;
}) {
  const gt = useGT();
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
          aria-label={gt`Paused runs`}
          className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-warning/5 px-4 py-1.5"
        >
          <Badge variant="warning">{gt`${{ count: pausedRuns.length }} paused`}</Badge>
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
        onShownRunChange={onShownRunChange}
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
  const m = useMessages();
  const question = onLens && node?.questions[0];
  const step = run.progress?.step;
  const stepLabel = step && STEP_STATUS.get(step.status);
  const card = (
    <>
      <span className="line-clamp-2 text-sm font-medium break-words">
        {run.title || run.workflow}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Badge variant={onLens ? "warning" : "outline"}>{m(BOARD_STATUS[run.status])}</Badge>
      </span>
      {question && (
        <span className="line-clamp-2 break-words">{Room.roomQuestionTitle(question)}</span>
      )}
      {(step || run.detail) && (
        <span className="line-clamp-2 break-words text-muted-foreground">
          {step ? `${step.name} · ${stepLabel ? m(stepLabel) : step.status}` : run.detail}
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
      <T>Review &amp; Decide</T>
    </Button>
  ) : (
    <Button size="xs" variant="outline" render={runLink(env, run.runId)}>
      <T>Open in Workflows</T>
    </Button>
  );

function TeamRoomBody({
  projectKey,
  shell,
  member,
  lens,
  initialRun,
  onLens,
}: {
  projectKey: string;
  shell: (page: RoomPage) => ReactNode;
  member: Member;
  lens: Room.ProjectBotLens;
  initialRun: string | undefined;
  onLens: OpenLens;
}) {
  const gt = useGT();
  const m = useMessages();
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
    <ErrBar err={error || gt`Could not load older runs.`} onRetry={refresh} />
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
            {isPending ? <T>Loading…</T> : <T>Load older runs</T>}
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
      const err = e instanceof Error && e.message ? e.message : gt`Could not start room run.`;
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
    team.error ??
    (unreadable.length ? gt`Profile unreadable: ${{ files: unreadable.join(", ") }}` : null);
  const { isReviewCoverageInvalidated: stale } = useLiveReviewCoverage(environmentId);
  const [target, setTarget] = useState<Target>();
  const [inboxRunId, setInboxRunId] = useState<string | null>(null);
  const inbox = lens === "needs-you";
  const currentRunId = inbox ? inboxRunId : target?.runId;
  const current = currentRunId ? byId.get(currentRunId) : undefined;
  const asks = current?.questions;
  const question =
    asks?.find((q) => askKey(q) === target?.ask) ??
    asks?.find((q) => Review.parseReviewCardData(q.request)?.items.length) ??
    asks?.[0];
  const panelRef = projectFolderRef({ environmentId, projectId }, workspaceRoot);
  const select = ({ runId }: WorkflowRun, preview?: WorkflowOpenQuestion, id?: string) => {
    const nonce = (target?.nonce ?? 0) + 1;
    const ask = preview && askKey(preview);
    setTarget({ runId, nonce, ask, ...(id && { id }) });
    showBotRun(panelRef, preview !== undefined);
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const append = useStableCallback((added: string) => {
    if (sendingRef.current) return;
    roomDrafts.edit(draftKey, [text.trimEnd(), added].filter(Boolean).join(" "));
    input.current?.focus();
  });
  const renderDetails = (tools: BotDetailsTools) => (
    <JeonGuWorkspaceDetailsCard
      {...tools}
      status="resolved"
      environmentId={environmentId}
      project={{ id: projectId, root: workspaceRoot }}
      cwd={workspaceRoot}
      preferred={[bots.find((b) => b.primary)?.model ?? null]}
    />
  );
  const stage = (body: ReactNode) =>
    shell({
      bots,
      body,
      renderDetails,
      panelRef,
      botContext: {
        environmentId,
        workspaceRoot,
        projectId,
        runId: current?.run.runId ?? null,
        botId: current ? assignedBot(current.run) || null : null,
        question: question ?? null,
        ...(current &&
          !inbox &&
          (question || current.run.status === "paused") && {
            onOpenDecide: () => onLens("needs-you", current.run.runId),
          }),
        itemRequest: question && target?.ask === askKey(question) ? target : null,
        ...(lens === "room" &&
          !comp.sending && { onTagItem: (label: string) => append(`[item: ${label}] `) }),
      },
    });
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
            <span className="shrink-0 text-xs text-muted-foreground">
              <T>Older questions</T>
            </span>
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
          onShownRunChange={setInboxRunId}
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
                {`${m(BOARD_COLUMN_LABEL[title])} (${xs.length})`}
              </h2>
              {xs.length ? (
                cards(xs, title === "Working" ? undefined : onLens)
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T context="no runs in this column">None.</T>
                </p>
              )}
            </section>
          ))}
        </div>
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-xs font-semibold">{gt`Ended (${{ count: ended.length }})`}</summary>
          <div className="mt-2 grid gap-3 @2xl:grid-cols-3">{cards(ended)}</div>
        </details>
        {olderFooter}
      </div>,
    );
  }
  const holdText = [
    holds.waitingCount > 0 && gt`${{ count: holds.waitingCount }} waiting on you`,
    holds.pausedRuns.length > 0 && gt`${{ count: holds.pausedRuns.length }} paused`,
  ]
    .filter(Boolean)
    .join(" · ");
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
        {room.runs.length ? (
          room.runs.map(mission)
        ) : isPending && !data ? (
          <p className="text-xs text-muted-foreground">
            <T>Loading runs…</T>
          </p>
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
        {holdText && (
          <ComposerBanner.Root detached variant="warning" role="alert" className="mb-2">
            <ComposerBanner.Row>
              <ComposerBanner.Icon>
                <AlertTriangleIcon />
              </ComposerBanner.Icon>
              <ComposerBanner.Content>
                <span className="truncate font-medium">{holdText}</span>
              </ComposerBanner.Content>
              <ComposerBanner.Actions>
                <Button size="xs" variant="outline" onClick={() => onLens("needs-you")}>
                  <T context="button that opens the runs that wait for the user">Needs You</T>
                </Button>
              </ComposerBanner.Actions>
            </ComposerBanner.Row>
          </ComposerBanner.Root>
        )}
        {comp.err ? (
          <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <span className="min-w-0 text-destructive wrap-anywhere">{comp.err}</span>
            <Button size="xs" variant="outline" render={setupLink}>
              <T>Open Setup</T>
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
                    <T>Review in Setup</T>
                  </Button>
                }
              />
            </div>
          )
        )}
        {bots.length > 0 && (
          <div className="mb-2 flex items-center gap-1 overflow-x-auto text-xs">
            <span className="shrink-0 text-muted-foreground">
              <T context="label before buttons that send the prompt to one bot">Route @:</T>
            </span>
            {bots.map((b) => chip(`@${b.id} `))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            ref={input}
            aria-label={gt`Team Room prompt`}
            placeholder={gt`Start a Team Room mission run…`}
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
            <T>Send</T>
          </Button>
        </div>
      </div>
    </div>,
  );
}

/** What the frame shows for an open checkout; without one its tools stay locked. */
type RoomPage = {
  readonly bots: Bot[];
  readonly body: ReactNode;
  readonly panelRef?: ScopedThreadRef;
  readonly botContext?: BotPanelContext;
  readonly renderDetails?: (tools: BotDetailsTools) => ReactNode;
};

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
  const gt = useGT();
  const m = useMessages();
  const checkout = resolveSpecialistCheckout(p.members, p.initialEnv, p.initialRoot);
  const { member } = checkout;
  const { name, place } = p.label;
  const title =
    p.lens === "room"
      ? gt`${{ project: name }} Team Room`
      : p.lens === "board"
        ? gt({ context: "a board of the project's runs" })`${{ project: name }} Board`
        : gt({ context: "runs that wait for the user" })`${{ project: name }} Needs You`;
  const shell = (page: RoomPage) => (
    <BotWorkspaceShell
      workspace={{
        panelRef: page.panelRef ?? null,
        threadRef: null,
        environmentId: member?.environmentId ?? null,
        projectId: member?.id ?? null,
        worktreePath: null,
        access: { status: checkout.status, historical: false, checkoutLock: null },
      }}
      botContext={page.botContext ?? { environmentId: null }}
      headerClassName={cn(place && "h-auto! max-h-none! py-1.5")}
      heading={
        <>
          <TeamHeading bots={page.bots} title={title} place={place} />
          <span className="flex-1" />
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
            <T context="button that opens the project's team setup">Edit</T>
          </Button>
        </>
      }
      belowHeader={
        <>
          <div className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b bg-muted/15 px-4 py-1.5 md:hidden">
            {LENSES.map(([l, label]) => (
              <Button
                key={l}
                size="xs"
                variant={p.lens === l ? "secondary" : "ghost"}
                aria-pressed={p.lens === l}
                onClick={() => p.onLens(l)}
              >
                {m(label)}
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
      }
      renderDetails={
        page.renderDetails ??
        (() => <JeonGuWorkspaceDetailsCard status={checkout.status} environmentId={null} />)
      }
      canDockDetails={member !== null && p.lens !== "needs-you"}
    >
      {page.body}
    </BotWorkspaceShell>
  );
  return member ? (
    <TeamRoomBody
      key={`${checkoutKey(member)}:${member.id}`}
      shell={shell}
      projectKey={p.projectKey}
      member={member}
      lens={p.lens}
      initialRun={p.initialRun}
      onLens={p.onLens}
    />
  ) : (
    shell({
      bots: [],
      body: (
        <p className="p-4 text-xs text-muted-foreground">
          {checkout.status === "choose"
            ? gt`This project is open in more than one place. Choose a computer to see its team.`
            : gt`The selected workspace checkout is not currently active.`}
        </p>
      ),
    })
  );
}
