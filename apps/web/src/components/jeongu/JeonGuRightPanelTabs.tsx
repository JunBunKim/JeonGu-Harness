// oxlint-disable t3code/no-untranslated-copy -- JeonGu translations are deferred until after release
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage, executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useMessages } from "gt-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import * as Team from "../team/team.logic";
import { useProjectTeamQuery } from "../team/useProjectTeams";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import * as Review from "../workflows/reviewCard.logic";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import type { Context } from "./JeonGuRightPanel";
import { SpecialistGuardrailsCard, SpecialistMemoryCard } from "./JeonGuSpecialistCards";
import { SpecialistErrRow } from "./JeonGuSpecialistReadOnlyThread";

type Live = Context & { environmentId: EnvironmentId };
const time = (h: Team.ThreadPointerEntry) => Date.parse(h.to ?? h.from ?? "") || 0;

function BotTab(p: Live & { workspaceRoot: string; botId: string }) {
  const { environmentId, workspaceRoot: cwd, botId, projectId } = p;
  const team = useProjectTeamQuery({ environmentId, cwd });
  const member = team.members.find((m) => m.kind === "bot" && m.bot.id === botId);
  const { bot, thread } = member?.kind === "bot" ? member : {};
  const target =
    p.threadId ??
    thread?.current ??
    thread?.history.toSorted((a, b) => time(a) - time(b)).at(-1)?.threadId;
  const tid = bot && target ? ThreadId.make(target) : null;
  const state = useEnvironmentThread(environmentId, projectId ? tid : null);
  const owner = Option.getOrNull(state.data)?.thread.projectId;
  const unavailable =
    tid && (!projectId || (!owner && (state.status === "deleted" || Option.isSome(state.error))));
  const enforcement = useEnvironmentQuery(
    tid && projectId && owner === projectId
      ? serverEnvironment.workflowThreadEnforcement({ environmentId, input: { threadId: tid } })
      : null,
  );
  const readFile = (relativePath: string) => {
    const input = { cwd, relativePath, allowMissing: true };
    return projectEnvironment.readFile({ environmentId, input });
  };
  const memory = useEnvironmentQuery(bot ? readFile(`team/${bot.id}/MEMORY.md`) : null);
  const registry = useContext(RegistryContext);
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const lock = useRef(false);
  const [pause, setPause] = useState({ busy: false, error: null as string | null });
  if (!bot && team.error) return <SpecialistErrRow msg={team.error} onRetry={team.refresh} />;
  if (!bot) return <p>{team.isPending ? "Loading bot…" : "Bot profile unavailable."}</p>;

  const toggle = async () => {
    if (lock.current || !canWrite || p.pauseBusy) return;
    if (p.onTogglePause) return p.onTogglePause();
    lock.current = true;
    setPause({ busy: true, error: null });
    const finish = (error: string | null) => {
      lock.current = false;
      setPause({ busy: false, error });
    };
    const relativePath = `team/${bot.id}/profile.json`;
    const read = await executeAtomQuery(registry, readFile(relativePath), {
      label: "read bot profile",
      reportFailure: false,
      refresh: true,
    });
    if (read._tag === "Failure" || read.value.exists === false || read.value.truncated)
      return finish("Could not read team profile.");
    const raw = read.value.contents;
    if (Team.isBotProfileProblem(Team.parseBotProfile(raw, relativePath)))
      return finish("Invalid bot profile. No changes made.");
    const contents = Team.toggleBotProfilePausedJson(raw, !bot.paused);
    if (!contents) return finish("Could not update profile JSON.");
    const result = await writeFile({ environmentId, input: { cwd, relativePath, contents } });
    if (result._tag === "Failure") return finish(atomCommandFailureMessage(result));
    team.refresh();
    finish(null);
  };
  const disabled = !canWrite || pause.busy || p.pauseBusy;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <strong>{bot.name}</strong>
        <Button size="xs" disabled={disabled} onClick={() => void toggle()}>
          {bot.paused ? "Resume" : "Pause"}
        </Button>
      </div>
      {pause.error && <SpecialistErrRow msg={pause.error} />}
      {owner && projectId && owner !== projectId ? (
        <SpecialistErrRow msg="Guardrails unavailable for another project's thread." />
      ) : unavailable ? (
        <SpecialistErrRow msg="Guardrails unavailable. Cannot verify thread." />
      ) : (
        <SpecialistGuardrailsCard bot={bot} currentTid={tid} enforcement={enforcement} />
      )}
      <SpecialistMemoryCard botId={bot.id} memory={memory} />
    </>
  );
}

const colors = { pass: "success", warn: "warning", fail: "error" } as const;
type Evidence = { check: Review.ReviewCardCheck; hash: string | null; stale: boolean };
export function ReviewCheckBadges({ check, hash, stale }: Evidence) {
  const m = useMessages();
  const source = Review.REVIEW_PROVENANCE_META[check.provenance];
  const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
  const coverage = Review.REVIEW_COVERAGE_META[Review.effectiveReviewCoverage(check, hash, stale)];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={colors[check.status]}>{check.status}</Badge>
      {check.label}
      <Badge variant={source.variant}>{m(source.label)}</Badge>
      {tier && <Badge variant="outline">{m(Review.REVIEW_ENFORCEMENT_LABEL[tier])}</Badge>}
      <Badge variant={coverage.variant}>{m(coverage.label)}</Badge>
    </div>
  );
}

const date = (iso: string) =>
  new Date(iso).toLocaleString("en-CA", { timeZone: "America/Vancouver", timeZoneName: "short" });
const card = "space-y-2 rounded-lg border bg-card p-3";
const noChecks = <p>No review checks or run check steps.</p>;
function ChecksTab(p: Live) {
  const { environmentId, question, onOpenDecide } = p;
  const requestRevise = useAtomSet(Review.reviewReviseRequestAtom);
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const tracker = useLiveReviewCoverage(environmentId);
  const review = Review.parseReviewCardData(question?.request);
  const hash = question ? readWorkflowQuestion(question).revisionHash : null;
  const stale = !question || !review || tracker.isReviewCoverageInvalidated(question, review);
  const reviseButton = (check: Review.ReviewReviseRequest["check"]) =>
    question &&
    review &&
    onOpenDecide && (
      <Button
        size="xs"
        disabled={!canAnswer}
        onClick={() => {
          requestRevise({ environmentId, question, check, items: review.items });
          onOpenDecide();
        }}
      >
        Revise
      </Button>
    );
  return (
    <>
      {review?.checks.length ? (
        review.checks.map((check, i) => (
          <article key={`${check.label}:${check.stepName ?? i}`} className={card}>
            <ReviewCheckBadges check={check} hash={hash} stale={stale} />
            {check.detail && <p>{check.detail}</p>}
            {reviseButton(check)}
          </article>
        ))
      ) : (
        <RunTab {...p} checks={reviseButton} />
      )}
      {question && onOpenDecide && (
        <Button size="sm" onClick={onOpenDecide}>
          Review &amp; Decide
        </Button>
      )}
    </>
  );
}

// Workflow check() persists a regular step. Its process can fail even if the step completed.
function checkSummary({ kind, result }: WorkflowStep) {
  if (kind !== "step" || !result || typeof result !== "object" || !("passed" in result))
    return null;
  if (typeof result.passed !== "boolean" || typeof result.exitCode !== "number") return null;
  return `${result.timedOut ? "Timed out" : result.passed ? "Passed" : "Failed"} · exit ${result.exitCode}`;
}

function Directory(p: Live & { directoryPath: string; name: string }) {
  const { environmentId, workspaceRoot: cwd, directoryPath, name } = p;
  const path = `${directoryPath}/${name}`;
  const query = useEnvironmentQuery(
    cwd ? projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } }) : null,
  );
  const found = query.data?.entries.some((e) => e.kind === "directory" && e.path === path);
  const listed = found ? "Present" : "Not listed";
  const status = query.isPending ? "Checking…" : query.data && !query.error ? listed : "Unknown";
  return <p>{`${path}/ · ${status}`}</p>;
}

type StepCheck = { label: string; detail: string };
function RunTab(p: Live & { checks?: (check: StepCheck) => ReactNode }) {
  const { environmentId, runId, checks } = p;
  const query = useEnvironmentQuery(
    runId ? serverEnvironment.workflowRun({ environmentId, input: { runId } }) : null,
  );
  if (!runId) return checks ? noChecks : <p>Select a run to inspect steps.</p>;
  if (query.error) return <SpecialistErrRow msg={query.error} onRetry={query.refresh} />;
  if (!query.data) return <p>{query.isPending ? "Loading run…" : "Run unavailable."}</p>;
  const { run, steps } = query.data;
  const link = <Link to="/workflows" search={{ env: environmentId, run: runId }} />;
  const shown = checks
    ? steps.filter(
        (s) => checkSummary(s) || (s.kind === "step" && /^check(?:$|[\s:/._-])/i.test(s.name)),
      )
    : steps;
  if (checks && !shown.length) return noChecks;
  return (
    <>
      {checks ? (
        <h3>Run check steps</h3>
      ) : (
        <>
          <h3 className="text-sm font-semibold">{run.title || run.workflow}</h3>
          <p>{`${run.workflow} · ${run.status}`}</p>
          {run.detail && <p>{run.detail}</p>}
          {run.resumesAt && <p>Resumes {date(run.resumesAt)}</p>}
          <Directory {...p} directoryPath=".jeongu/bot-staging" name={runId} />
          <Directory {...p} directoryPath=".jeongu" name="bot-backup" />
          <Button size="sm" render={link}>
            Open full run in Workflows
          </Button>
        </>
      )}
      {!shown.length && <p>No steps yet.</p>}
      {shown.map((step) => {
        const summary = checkSummary(step);
        const detail = step.detail || step.said;
        const found = [summary, detail].filter(Boolean).join(" · ");
        return (
          <article key={step.name} className={card}>
            <strong>{step.name}</strong>
            <p>{`${step.kind} · ${step.status}`}</p>
            <p className="text-muted-foreground">
              {date(step.startedAt)}
              {step.endedAt && ` → ${date(step.endedAt)}`}
            </p>
            {summary && <p>{summary}</p>}
            {detail && <p>{detail}</p>}
            {checks?.({ label: step.name, detail: found })}
          </article>
        );
      })}
    </>
  );
}

type Secondary = { tab: "bot" | "checks" | "runs"; context: Context };
export function JeonGuRightPanelSecondaryTab({ tab, context }: Secondary) {
  const { environmentId, workspaceRoot, botId } = context;
  let body = <p>Select a run.</p>;
  if (tab === "bot") {
    const key = JSON.stringify([environmentId, workspaceRoot, botId]);
    body =
      environmentId && workspaceRoot && botId ? (
        <BotTab key={key} {...{ ...context, environmentId, workspaceRoot, botId }} />
      ) : (
        <p>Select a bot or run assigned to a bot to inspect guardrails and memory.</p>
      );
  } else if (environmentId) {
    const Tab = tab === "checks" ? ChecksTab : RunTab;
    body = <Tab {...context} environmentId={environmentId} />;
  }
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs wrap-anywhere">{body}</div>
  );
}
