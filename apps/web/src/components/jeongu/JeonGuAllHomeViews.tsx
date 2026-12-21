// oxlint-disable t3code/no-untranslated-copy -- JeonGu Bot UX translations are deferred until after release
import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import * as Review from "../workflows/reviewCard.logic";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import { homeStage } from "./jeonguBotsHome.logic";
import type { useJeonGuPanel } from "./jeonguPanelCoordination";
import { JeonGuRightPanel } from "./JeonGuRightPanel";

type Row = ReturnType<typeof homeStage>["rows"][number];
type Ask = Row["open"][number];
type Target = { key: string; ask: string | undefined; id?: string; nonce: number };
const questionKey = (q: Ask) => JSON.stringify([q.name, q.askedAt, q.askingId]);
const firstReview = (row: Row) =>
  row.open.find((q) => Review.parseReviewCardData(q.request)?.items.length) ?? row.open[0];
const line = "flex flex-wrap items-center gap-1.5";
const card = "space-y-2 rounded-lg border bg-card p-3";
const colors = { pass: "success", warn: "warning", fail: "error" } as const;
const to = "/bots/$projectKey";
const label = (s: string) => <span className="max-w-32 truncate">{s}</span>;

function LiveReviews(p: {
  env: EnvironmentId;
  rows: Row[];
  heading: (row: Row, q: Ask) => ReactNode;
}) {
  const tracker = useLiveReviewCoverage(p.env);
  const m = useMessages();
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
          {review.checks.map((check, i) => {
            const source = Review.REVIEW_PROVENANCE_META[check.provenance];
            const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
            const state = Review.effectiveReviewCoverage(check, hash, stale);
            const coverage = Review.REVIEW_COVERAGE_META[state];
            return (
              <div className={line} key={`${check.label}:${check.stepName ?? i}`}>
                <Badge variant={colors[check.status]}>{check.status}</Badge>
                {check.label}
                <Badge variant={source.variant}>{m(source.label)}</Badge>
                {tier && (
                  <Badge variant="outline">{m(Review.REVIEW_ENFORCEMENT_LABEL[tier])}</Badge>
                )}
                <Badge variant={coverage.variant}>{m(coverage.label)}</Badge>
              </div>
            );
          })}
        </article>
      );
    }),
  );
}

export function JeonGuAllHomeViews(p: {
  panel: Omit<ReturnType<typeof useJeonGuPanel>, "measure">;
  checks: boolean;
  groups: Parameters<typeof homeStage>[0];
  envIds: readonly EnvironmentId[];
  filter: EnvironmentId | null;
  envLabel: (env: EnvironmentId) => string;
  onInbox: (env: EnvironmentId, run: string) => void;
}) {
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
  const root = current?.project?.root ?? Review.parseReviewCardData(question?.request)?.projectRoot;
  const preview = (row: Row, q = firstReview(row), id?: string) => {
    const nonce = (target?.nonce ?? 0) + 1;
    setTarget({ key: row.key, ask: q && questionKey(q), nonce, ...(id && { id }) });
    p.panel.onTabChange("preview");
  };
  const ended = rows.filter((r) => r.column === "Ended");
  const title = ({ run, project, env }: Row) => (
    <span className={line}>
      <Badge variant="info">{label(project?.displayName ?? "Unassigned")}</Badge>
      {p.envIds.length > 1 && <Badge variant="outline">{label(p.envLabel(env))}</Badge>}
      {run.status === "paused" ? <Badge variant="warning">Paused</Badge> : run.status}
      <strong>{run.title || run.workflow}</strong>
    </span>
  );
  const actions = (row: Row, check?: Ask) => {
    const q = check ?? firstReview(row);
    const items = Review.parseReviewCardData(q?.request)?.items;
    const { env, run, project } = row;
    const runId = run.runId;
    const target = project && ({ to, params: { projectKey: project.projectKey } } as const);
    const search = { env, root: project?.root };
    const review = { ...search, lens: "needs-you", run: runId } as const;
    const decide = target ? (
      <Link {...target} search={review} />
    ) : (
      <button type="button" onClick={() => p.onInbox(env, runId)} />
    );
    return (
      <div className={line}>
        {check && (
          <button
            type="button"
            className="cursor-pointer text-left after:absolute after:inset-0 hover:underline"
            onClick={() => preview(row, check)}
          >
            {title(row)}
          </button>
        )}
        {items?.length ? (
          <div className="relative flex min-w-0 gap-1 overflow-x-auto">
            <Button size="xs" variant="outline" onClick={() => preview(row, q)}>
              Preview
            </Button>
            {items.map((i) => (
              <Button key={i.id} size="xs" variant="ghost" onClick={() => preview(row, q, i.id)}>
                {label(i.label)}
              </Button>
            ))}
          </div>
        ) : null}
        <Button size="xs" render={decide}>
          Review &amp; Decide
        </Button>
        {target && (
          <Button size="xs" variant="outline" render={<Link {...target} search={search} />}>
            Open Project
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
          select(selected === row.key ? null : row.key);
          preview(row);
        }}
      >
        {title(row)}
      </button>
      {selected === row.key && (
        <>
          <p>{`${row.run.workflow} · ${row.run.runId}`}</p>
          <p>{row.run.detail ?? row.run.promptSummary}</p>
          {actions(row)}
        </>
      )}
    </article>
  );
  const visible = live.filter((s) => !p.filter || s.environmentId === p.filter);
  const ready = visible.every((s) => s.result._tag === "Success");
  const stage = (
    <div className="@container min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs wrap-anywhere">
      {visible.map(({ environmentId: id, result }) => {
        if (result._tag === "Success") return null;
        const state = result._tag === "Failure" ? "Unavailable" : "Loading…";
        return <p key={id}>{`${p.envLabel(id)} · ${state}`}</p>;
      })}
      {p.checks && <h2 className="font-semibold">Open review checks</h2>}
      <div className="space-y-2">
        {p.envIds.map((env) => {
          const runs = p.checks ? rows.filter((r) => r.env === env) : [];
          return <LiveReviews key={env} env={env} rows={runs} heading={actions} />;
        })}
        {p.checks && ready && <p className="hidden only:block">No open review checks</p>}
      </div>
      {p.checks && <h2 className="font-semibold">Active and recent runs</h2>}
      {p.checks && ready && !rows.length && idle.length > 0 && <p>No active or recent runs.</p>}
      {p.checks ? (
        rows.map(runCard)
      ) : (
        <>
          <div className="grid gap-3 @2xl:grid-cols-3">
            {["Working", "Needs You", "Held"].map((name) => (
              <section key={name} className="min-w-0 space-y-2 rounded-lg bg-muted/30 p-2">
                <h2 className="font-semibold">{name}</h2>
                {rows.filter((r) => r.column === name).map(runCard)}
              </section>
            ))}
          </div>
          <details className="space-y-2">
            <summary className="cursor-pointer">Ended ({ended.length})</summary>
            {ended.map(runCard)}
          </details>
          <div className={line}>
            {idle.map(({ displayName, search, ...params }) => (
              <Link key={params.projectKey} to={to} params={params} search={search}>
                <span className="block rounded-lg border p-3 hover:bg-muted">
                  {displayName} · Idle
                </span>
              </Link>
            ))}
          </div>
        </>
      )}
      {!rows.length && !idle.length && ready && (
        <Link to="/bots/setup" className="underline">
          No projects or runs yet. Open Setup
        </Link>
      )}
    </div>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {stage}
      <JeonGuRightPanel
        {...p.panel}
        environmentId={current?.env ?? null}
        workspaceRoot={root ?? null}
        runId={current?.run.runId ?? null}
        question={question ?? null}
        itemRequest={target}
      />
    </div>
  );
}
