import { useAtomValue } from "@effect/atom-react";
import {
  checkoutComputer,
  checkoutPlace,
  type ProjectLabel,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  readWorkflowQuestion,
  workflowRequestBeyondTitle,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { projectFolderRef } from "../../projectFolderRef";
import { makeBotsPanelRef } from "../../rightPanelStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import * as Review from "../workflows/reviewCard.logic";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import type { BotPanelContext } from "./BotPanelTab";
import type { BotWorkspace } from "./BotWorkspaceShell";
import { homeStage } from "./jeonguBotsHome.logic";
import { showBotRun } from "./jeonguPanelCoordination";
import { ReviewCheckBadges } from "./JeonGuRightPanelTabs";
import type { BotComputers } from "./useBotsEnabled";

const RUN_STATUS = {
  running: msg({ context: "workflow run status" })`running`,
  waiting: msg({ context: "workflow run status" })`waiting`,
  completed: msg({ context: "workflow run status" })`completed`,
  stopped: msg({ context: "workflow run status" })`stopped`,
  skipped: msg({ context: "workflow run status" })`skipped`,
  cancelled: msg({ context: "workflow run status" })`cancelled`,
} as const;
/** Keyed by the `column` that `homeStage` gives a row. */
const COLUMNS = {
  Working: msg({ context: "board column for runs in progress" })`Working`,
  "Needs You": msg({ context: "runs that wait for the user" })`Needs You`,
  Held: msg({ context: "board column for paused runs" })`Held`,
} as const;
type Row = ReturnType<typeof homeStage>["rows"][number];
type Ask = Row["open"][number];
type Target = { key: string; ask: string | undefined; id?: string; nonce: number };
const questionKey = (q: Ask) => JSON.stringify([q.name, q.askedAt, q.askingId]);
const firstReview = (row: Row) =>
  row.open.find((q) => Review.parseReviewCardData(q.request)?.items.length) ??
  row.open.find((q) => Review.parseReviewCardData(q.request)?.checks.length) ??
  row.open[0];
const line = "flex flex-wrap items-center gap-1.5";
const card = "space-y-2 rounded-lg border bg-card p-3";
const to = "/bots/$projectKey";
const decision = ({ project, env, run }: Row) =>
  project &&
  ({
    to,
    params: { projectKey: project.projectKey },
    search: { env, root: project.root, lens: "needs-you", run: run.runId },
  } as const);
const waitsOnYou = ({ open, run }: Row) => open.length > 0 || run.status === "paused";
const label = (s: string) => <span className="max-w-32 truncate">{s}</span>;

function LiveReviews(p: {
  env: EnvironmentId;
  rows: Row[];
  heading: (row: Row, q: Ask) => ReactNode;
}) {
  const tracker = useLiveReviewCoverage(p.env);
  return p.rows.flatMap((row) =>
    row.open.map((q) => {
      const review = Review.parseReviewCardData(q.request);
      if (!review?.checks.length) return null;
      const stale = tracker.isReviewCoverageInvalidated(q, review);
      const hash = readWorkflowQuestion(q).revisionHash;
      return (
        <article className={`relative ${card}`} key={JSON.stringify([q.runId, q.name, q.askingId])}>
          {p.heading(row, q)}
          <p>{review.summary}</p>
          {review.checks.map((check, i) => (
            <ReviewCheckBadges
              key={`${check.label}:${check.stepName ?? i}`}
              {...{ check, hash, stale }}
            />
          ))}
        </article>
      );
    }),
  );
}

export type AllHomePage = {
  readonly body: ReactNode;
  readonly workspace: BotWorkspace;
  readonly botContext: BotPanelContext;
};

/** The one open project a run belongs to; several matches name no folder to work in. */
function runMember(groups: readonly SidebarProjectSnapshot[], { env, project }: Row) {
  const group = groups.find((g) => g.projectKey === project?.projectKey);
  const matches = (group?.memberProjects ?? []).filter(
    (m) =>
      !m.archivedAt &&
      !m.isScratch &&
      m.environmentId === env &&
      normPath(m.workspaceRoot) === project?.root,
  );
  return matches.length === 1 ? matches[0]! : null;
}

/** The tools of the picked run's project folder, locked until a run names one. */
export function runWorkspace(
  groups: readonly SidebarProjectSnapshot[],
  row: Row | undefined,
): BotWorkspace {
  const member = row ? runMember(groups, row) : null;
  return {
    panelRef: !row
      ? null
      : member
        ? projectFolderRef({ environmentId: row.env, projectId: member.id }, member.workspaceRoot)
        : makeBotsPanelRef(row.env, "all-projects"),
    threadRef: null,
    environmentId: row?.env ?? null,
    projectId: member?.id ?? null,
    worktreePath: null,
    access: {
      status: "resolved",
      historical: false,
      checkoutLock: !row
        ? msg("Select a run first")
        : member
          ? null
          : msg("This run matches no single open project, so its tools are locked."),
    },
  };
}

/** What the Bot tabs read about the picked run. */
export function runContext(
  groups: readonly SidebarProjectSnapshot[],
  row: Row | undefined,
): BotPanelContext {
  const member = row ? runMember(groups, row) : null;
  const tags = row?.run.tags;
  const bot = tags?.find((t) => t.startsWith("now:")) ?? tags?.find((t) => t.startsWith("bot:"));
  return {
    environmentId: row?.env ?? null,
    workspaceRoot: member?.workspaceRoot ?? null,
    projectId: member?.id ?? null,
    botId: bot?.slice(4) ?? null,
    runId: row?.run.runId ?? null,
    question: row ? (firstReview(row) ?? null) : null,
  };
}

export function JeonGuAllHomeViews(p: {
  checks: boolean;
  groups: readonly SidebarProjectSnapshot[];
  labels: ReadonlyMap<string, ProjectLabel>;
  envIds: readonly EnvironmentId[];
  computers: BotComputers;
  filter: EnvironmentId | null;
  envLabel: (env: EnvironmentId) => string;
  onInbox: (env: EnvironmentId, run: string) => void;
  /** The page's frame, given the folder and the run that are picked here. */
  shell: (page: AllHomePage) => ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const live = useAtomValue(
    serverEnvironment.workflowsLiveAcross(JSON.stringify(p.envIds.toSorted())),
  );
  const sources = live.flatMap(({ environmentId: env, result }) =>
    result._tag === "Success" ? [{ env, ...result.value }] : [],
  );
  const { rows, idle } = homeStage(p.groups, sources, p.filter);
  const [selected, select] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const current = rows.find((r) => r.key === target?.key);
  const question = current?.open.find((q) => questionKey(q) === target?.ask);
  const workspace = runWorkspace(p.groups, current);
  const openDecide = () => {
    if (!current) return;
    const route = decision(current);
    if (route) void navigate(route);
    else p.onInbox(current.env, current.run.runId);
  };
  const focus = (row: Row, q = firstReview(row), item?: { id?: string }) => {
    const nonce = (target?.nonce ?? 0) + 1;
    setTarget({ key: row.key, ask: q && questionKey(q), nonce, ...item });
    const { panelRef } = runWorkspace(p.groups, row);
    if (panelRef) showBotRun(panelRef, item !== undefined);
  };
  const ended = rows.filter((r) => r.column === "Ended");
  const title = ({ run, project, env }: Row) => {
    const names = project && p.labels.get(project.projectKey);
    const plainName = p.envLabel(env);
    const computer = project ? checkoutComputer(names, env, project.root, plainName) : plainName;
    const showComputer = p.envIds.length > 1;
    // With several checkouts the computer must be readable in full, and a badge would cut it off.
    const inFull = showComputer && (names?.computers.size ?? 0) > 1 ? computer : undefined;
    const place = (project && checkoutPlace(names, env, project.root)) ?? inFull;
    return (
      <span className={line}>
        <Badge variant="info">
          {label(project?.displayName ?? gt({ context: "a run without a project" })`Unassigned`)}
        </Badge>
        {place && <span className="text-muted-foreground">{place}</span>}
        {!place && showComputer && <Badge variant="outline">{label(computer)}</Badge>}
        {run.status === "paused" ? (
          <Badge variant="warning">{gt({ context: "workflow run status" })`Paused`}</Badge>
        ) : (
          m(RUN_STATUS[run.status])
        )}
        <strong>{run.title || run.workflow}</strong>
      </span>
    );
  };
  const actions = (row: Row, check?: Ask) => {
    const q = check ?? firstReview(row);
    const items = Review.parseReviewCardData(q?.request)?.items;
    const preview = (id?: string) => focus(row, q, id ? { id } : {});
    const { env, run, project } = row;
    const runId = run.runId;
    const target = project && ({ to, params: { projectKey: project.projectKey } } as const);
    const search = { env, root: project?.root };
    const review = decision(row);
    const decide = review ? (
      <Link {...review} />
    ) : (
      <button type="button" onClick={() => p.onInbox(env, runId)} />
    );
    return (
      <div className={line}>
        {check && (
          <button
            type="button"
            className="cursor-pointer text-left after:absolute after:inset-0 hover:underline"
            onClick={() => focus(row, check)}
          >
            {title(row)}
          </button>
        )}
        {items?.length ? (
          <div className="relative flex min-w-0 gap-1 overflow-x-auto">
            <Button size="xs" variant="outline" onClick={() => preview()}>
              <T context="opens a run's files in the panel">Preview</T>
            </Button>
            {items.map((i) => (
              <Button key={i.id} size="xs" variant="ghost" onClick={() => preview(i.id)}>
                {label(i.label)}
              </Button>
            ))}
          </div>
        ) : null}
        {waitsOnYou(row) ? (
          <Button size="xs" render={decide}>
            <T>Review &amp; Decide</T>
          </Button>
        ) : (
          !target && (
            <Button
              size="xs"
              variant="outline"
              render={<Link to="/workflows" search={{ env, run: runId }} />}
            >
              <T>Open in Workflows</T>
            </Button>
          )
        )}
        {target && (
          <Button size="xs" variant="outline" render={<Link {...target} search={search} />}>
            <T>Open Project</T>
          </Button>
        )}
      </div>
    );
  };
  const runCard = (row: Row) => (
    <article key={row.key} className={card}>
      <button
        type="button"
        aria-expanded={selected === row.key}
        className="w-full cursor-pointer text-left hover:underline"
        onClick={() => {
          if (selected === row.key) {
            setTarget(null);
            return select(null);
          }
          select(row.key);
          focus(row);
        }}
      >
        {title(row)}
      </button>
      {selected === row.key && (
        <>
          <p>{`${row.run.workflow} · ${row.run.runId}`}</p>
          <p>{row.run.detail ?? workflowRequestBeyondTitle(row.run)}</p>
          {actions(row)}
        </>
      )}
    </article>
  );
  const visible = live.filter((s) => !p.filter || s.environmentId === p.filter);
  const ready = visible.length > 0 && visible.every((s) => s.result._tag === "Success");
  const away = p.filter ? [] : p.computers.away;
  const stage = (
    <div className="@container min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs wrap-anywhere">
      {visible.map(({ environmentId: id, result }) => {
        if (result._tag === "Success") return null;
        const name = p.envLabel(id);
        return (
          <p key={id}>
            {result._tag === "Failure" ? gt`${{ name }} · Unavailable` : gt`${{ name }} · Loading…`}
          </p>
        );
      })}
      {away.map((id) => (
        <p key={id}>{gt`${{ name: p.envLabel(id) }} is offline`}</p>
      ))}
      {p.checks && (
        <h2 className="font-semibold">
          <T>Open review checks</T>
        </h2>
      )}
      <div className="space-y-2">
        {p.envIds.map((env) => {
          const runs = p.checks ? rows.filter((r) => r.env === env) : [];
          return <LiveReviews key={env} env={env} rows={runs} heading={actions} />;
        })}
        {p.checks && ready && (
          <p className="hidden only:block">
            <T>No open review checks</T>
          </p>
        )}
      </div>
      {p.checks && (
        <h2 className="font-semibold">
          <T>Active and recent runs</T>
        </h2>
      )}
      {p.checks && ready && !rows.length && idle.length > 0 && (
        <p>
          <T>No active or recent runs.</T>
        </p>
      )}
      {p.checks ? (
        rows.map(runCard)
      ) : (
        <>
          <div className="grid gap-3 @2xl:grid-cols-3">
            {Object.entries(COLUMNS).map(([name, heading]) => (
              <section key={name} className="min-w-0 space-y-2 rounded-lg bg-muted/30 p-2">
                <h2 className="font-semibold">{m(heading)}</h2>
                {rows.filter((r) => r.column === name).map(runCard)}
              </section>
            ))}
          </div>
          <details className="space-y-2">
            <summary className="cursor-pointer">{gt`Ended (${{ count: ended.length }})`}</summary>
            {ended.map(runCard)}
          </details>
          <div className={line}>
            {idle.map(({ displayName, search, ...params }) => (
              <Link key={params.projectKey} to={to} params={params} search={search}>
                <span className="block rounded-lg border p-3 hover:bg-muted">
                  {gt`${{ name: p.labels.get(params.projectKey)?.text ?? displayName }} · Idle`}
                </span>
              </Link>
            ))}
          </div>
        </>
      )}
      {!rows.length &&
        !idle.length &&
        ready &&
        (p.computers.projects === "loading" ? (
          <p>
            <T>Loading your projects…</T>
          </p>
        ) : (
          <Link to="/bots/setup" className="underline">
            {away.length
              ? gt`No projects or runs on the connected computers. Open Setup`
              : gt`No projects or runs yet. Open Setup`}
          </Link>
        ))}
    </div>
  );
  return p.shell({
    body: stage,
    workspace,
    botContext: {
      ...runContext(p.groups, current),
      ...(current && waitsOnYou(current) && { onOpenDecide: openDecide }),
      question: question ?? null,
      itemRequest: target,
    },
  });
}
