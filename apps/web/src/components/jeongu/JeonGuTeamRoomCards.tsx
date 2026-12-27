import {
  readWorkflowQuestion,
  workflowCoordinatorReply,
  workflowRequestBeyondTitle,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowOpenQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode, type ReactElement } from "react";
import { observeIntersection } from "../../lib/observeIntersection";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import type { Bot } from "../team/team.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import * as Review from "../workflows/reviewCard.logic";
import type { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { projectTileMonogram, scopeAccent } from "./jeonguScopeRail.logic";

const pill = "max-w-full rounded-xl wrap-anywhere bg-muted px-3 py-1";
const row = "flex flex-wrap items-center gap-1.5";
const tile = (id: string) =>
  `grid size-6 place-items-center rounded-lg border border-background text-2xs font-bold ${scopeAccent(id)}`;
const coordinator = (bots: Bot[]) => bots.find((b) => b.primary);

export function TeamHeading(p: { bots: Bot[]; title: string; place: string | undefined }) {
  const gt = useGT();
  const { bots, title, place } = p;
  const lead = coordinator(bots);
  return (
    <>
      <div className="hidden shrink-0 items-center -space-x-0.5 empty:hidden sm:flex">
        {bots.slice(0, 4).map((b) => (
          <span key={b.id} role="img" aria-label={b.name} className={tile(b.id)}>
            {projectTileMonogram(b.name)}
          </span>
        ))}
        {bots.length > 4 && <span className="pl-2 text-xs">+{bots.length - 4}</span>}
      </div>
      <h1 className="min-w-0 text-sm font-semibold">
        <span className="block truncate"># {title}</span>
        <JeonGuProjectPlace place={place} />
      </h1>
      {lead && (
        <Badge variant="info" className="hidden lg:inline-flex">
          <span className="max-w-48 truncate">{gt`1× ★ ${{ name: lead.name }} router`}</span>
        </Badge>
      )}
    </>
  );
}

export function ReadyCard(p: {
  bots: Bot[];
  setup: ReactElement;
  chip: (s: string) => ReactNode;
  unaccepted: boolean;
}) {
  const gt = useGT();
  const lead = coordinator(p.bots);
  return (
    <section className="m-auto w-full max-w-xl space-y-4 rounded-xl border bg-card p-5 text-center text-xs">
      {p.bots.length ? (
        <>
          <h2 className="text-base font-semibold">
            {p.unaccepted ? gt`Your team is waiting for your review` : gt`Your team is ready`}
          </h2>
          <div className={`${row} justify-center`}>
            {p.bots.map((b) => (
              <span key={b.id} className={pill}>
                <strong>{b.name}</strong> · {b.job}
              </span>
            ))}
          </div>
          {lead && (
            <p>{gt`Prompts route through ${{ name: lead.name }}, your Coordinator (1× router).`}</p>
          )}
          <div className={`${row} justify-center`}>
            {[gt`Plan the next milestone`, gt`Review recent changes`, gt`Summarize blockers`].map(
              p.chip,
            )}
          </div>
        </>
      ) : (
        <>
          <h2 className="text-sm font-semibold">
            <T>This project doesn’t have a bot team yet.</T>
          </h2>
          <Button size="sm" render={p.setup}>
            <T>Open Setup</T>
          </Button>
        </>
      )}
    </section>
  );
}

export const assignedBot = ({ tags }: WorkflowRun) =>
  (tags?.find((t) => t.startsWith("now:")) ?? tags?.find((t) => t.startsWith("bot:")))?.slice(4);

const CHECK = {
  pass: { variant: "success", label: msg({ context: "result of a check" })`pass` },
  fail: { variant: "error", label: msg({ context: "result of a check" })`fail` },
  warn: { variant: "warning", label: msg({ context: "result of a check" })`warn` },
} as const;
const RUN_STATUS = {
  running: msg({ context: "workflow run status" })`Working`,
  waiting: msg({ context: "workflow run status" })`Waiting`,
  paused: msg({ context: "workflow run status" })`Paused`,
  completed: msg({ context: "workflow run status" })`Completed`,
  stopped: msg({ context: "workflow run status" })`Stopped`,
  skipped: msg({ context: "workflow run status" })`Skipped`,
  cancelled: msg({ context: "workflow run status" })`Cancelled`,
} as const;

/** The recorded reason, or the Coordinator's whole reply, which only the run's steps hold. */
function RunOutcome({ run, environmentId }: { run: WorkflowRun; environmentId: EnvironmentId }) {
  const [seen, setSeen] = useState(false);
  // One read per ended Coordinator mission, and only once its card is on screen.
  const mayReply = run.status === "stopped" && assignedBot(run) === "coordinator";
  const { data } = useEnvironmentQuery(
    mayReply && seen
      ? serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } })
      : null,
  );
  const reply = data && workflowCoordinatorReply(run, data.steps);
  const observe = (el: HTMLElement | null) =>
    el && mayReply && !seen
      ? observeIntersection(el, (entry) => entry.isIntersecting && setSeen(true))
      : undefined;
  return reply ? (
    <section className="relative z-20 w-fit max-w-full space-y-1 rounded-lg border bg-background/60 p-3">
      <h3 className="font-semibold">
        <T>Coordinator’s reply</T>
      </h3>
      <p dir="auto" className="whitespace-pre-wrap">
        {reply}
      </p>
    </section>
  ) : (
    <p ref={observe} dir="auto" className="text-muted-foreground">
      {run.detail}
    </p>
  );
}

export function RunCard(p: {
  environmentId: EnvironmentId;
  run: WorkflowRun;
  questions: readonly WorkflowOpenQuestion[];
  stale: ReturnType<typeof useLiveReviewCoverage>["isReviewCoverageInvalidated"];
  selected: boolean;
  onSelect: (preview?: WorkflowOpenQuestion, id?: string) => void;
  action: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, run, questions } = p;
  const bot = assignedBot(run);
  const request = workflowRequestBeyondTitle(run);
  const step = run.progress?.step;
  const failed = run.status === "stopped" && step?.status === "failed";
  const status = questions.length
    ? gt({ context: "workflow run status: it waits on a person" })`Needs You`
    : failed
      ? gt({ context: "workflow run status" })`Failed`
      : m(RUN_STATUS[run.status]);
  return (
    <article
      aria-current={p.selected}
      className="relative isolate mx-auto w-full max-w-4xl space-y-3 rounded-xl border bg-card p-3 text-xs wrap-anywhere hover:border-primary/50 aria-current:border-primary"
    >
      <button
        type="button"
        onClick={() => p.onSelect()}
        className="block w-fit max-w-full cursor-pointer rounded-lg bg-primary/10 px-3 py-2 text-left after:absolute after:inset-0 after:z-10"
      >
        <strong className="text-sm">{run.title || run.workflow}</strong>
        {request && <span className="mt-1 block">{request}</span>}
      </button>
      <details>
        <summary className="relative z-20 w-fit cursor-pointer [&>span]:mr-1">
          <Badge variant={questions.length || run.status === "paused" ? "warning" : "secondary"}>
            {status}
          </Badge>
          {bot && <Badge variant="info">@{bot}</Badge>} {step?.name}
        </summary>
        <p className="mt-1 text-muted-foreground">
          {run.workflow} · {run.runId}
        </p>
      </details>
      {run.detail && <RunOutcome run={run} environmentId={environmentId} />}
      {questions.map((q) => {
        const review = Review.parseReviewCardData(q.request);
        if (!review) return null;
        const stale = p.stale(q, review);
        const hash = readWorkflowQuestion(q).revisionHash;
        return (
          <section
            key={JSON.stringify([q.name, q.askingId, q.askedAt])}
            className="space-y-2 rounded-lg border bg-background/60 p-3"
          >
            <h3 className="font-semibold">
              <T context="heading over work waiting for a person's approval">Sign-off</T>
            </h3>
            <p>{review.summary}</p>
            {review.items.length > 0 && (
              <div className={`relative z-20 ${row}`}>
                <Button size="xs" variant="ghost" onClick={() => p.onSelect(q)}>
                  <T context="opens review files in the side panel">Preview</T>
                </Button>
                {review.items.map(({ id, label }) => (
                  <Button key={id} size="xs" variant="outline" onClick={() => p.onSelect(q, id)}>
                    <span className="max-w-40 truncate">{label}</span>
                  </Button>
                ))}
              </div>
            )}
            {review.checks.map((check, i) => {
              const key = JSON.stringify([check.label, check.stepName ?? i, check.targetItemId]);
              const source = Review.REVIEW_PROVENANCE_META[check.provenance];
              const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
              const coverage =
                Review.REVIEW_COVERAGE_META[Review.effectiveReviewCoverage(check, hash, stale)];
              return (
                <div key={key} className={row}>
                  <Badge variant={CHECK[check.status].variant}>
                    {m(CHECK[check.status].label)}
                  </Badge>
                  {check.label}
                  <Badge variant={source.variant}>{m(source.label)}</Badge>
                  {tier && (
                    <Badge variant="outline">{m(Review.REVIEW_ENFORCEMENT_LABEL[tier])}</Badge>
                  )}
                  <Badge variant={coverage.variant}>{m(coverage.label)}</Badge>
                  {check.detail && (
                    <p dir="auto" className="w-full text-muted-foreground">
                      {check.detail}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
      <div className="relative z-20 w-fit">{p.action}</div>
    </article>
  );
}
