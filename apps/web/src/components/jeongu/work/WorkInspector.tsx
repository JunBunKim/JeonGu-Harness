import {
  currentWorkRun,
  workBranch,
  type WorkGraph,
  type WorkNode,
  type WorkRun,
} from "@t3tools/client-runtime/work/graph";
import {
  WORK_ATTEMPT_LABELS,
  WORK_FAILURE_CLASS_LABELS,
  WORK_RELATION_LABELS,
  workAge,
  workPressureLabel,
  workStateLabel,
} from "@t3tools/client-runtime/work/labels";
import {
  distinctWorkRuns,
  measureRunDelay,
  measureWorkQueue,
  measureWorkRates,
  rankWorkSpans,
  type WorkPressure,
} from "@t3tools/client-runtime/work/measures";
import type { WorkReading } from "@t3tools/client-runtime/work/monitor";
import type {
  RunDiagnosticsAvailability,
  RunDiagnosticsLookupClient,
} from "@t3tools/client-runtime/work/run-diagnostics";
import type { HostPressureKind } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { use, useId, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { RunDiagnosticsSection } from "./RunDiagnosticsSection";
import {
  agentName,
  useWorkTime,
  WorkNowContext,
  WorkReadingText,
  WorkToneIcon,
} from "./workPresentation";

const PRESSURE_ORDER = [
  "cpu",
  "memory",
  "io",
  "disk",
] as const satisfies ReadonlyArray<HostPressureKind>;

export interface WorkHost {
  readonly label: string | null;
  readonly pressure: Readonly<Record<HostPressureKind, WorkPressure>>;
  /** A one-time reading of the machine, taken only when the viewer asks for it. */
  readonly snapshot: ReactNode;
}

export interface WorkInspectorProps {
  readonly graph: WorkGraph;
  readonly node: WorkNode;
  readonly reading: WorkReading | undefined;
  readonly connected: boolean;
  readonly host: WorkHost;
  readonly diagnostics: {
    readonly lookupClient: RunDiagnosticsLookupClient;
    readonly availability: (environmentId: WorkRun["environmentId"]) => RunDiagnosticsAvailability;
  };
  readonly onSelect: (key: string) => void;
  readonly onOpenThread: (node: WorkNode) => void;
  /** Present when the inspector sits under its card and the graph is above it. */
  readonly onReturn?: (() => void) | undefined;
  /** Present when Settings can open this environment's diagnostics for this viewer. */
  readonly onOpenEnvironmentDiagnostics?: (() => void) | undefined;
}

function Facts({ rows }: { rows: ReadonlyArray<readonly [label: string, value: ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 wrap-break-word tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-1">
      <h4 id={id} className="font-medium">
        {title}
      </h4>
      {children}
    </section>
  );
}

function Evidence({ node }: { node: WorkNode }) {
  const m = useMessages();
  const gt = useGT();
  const formatTime = useWorkTime();
  if (node.kind !== "agent") return null;
  return (
    <Section title={<T>Evidence</T>}>
      {node.checks.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No check recorded. A command or an exit code on its own is not one.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {node.checks.map((check) => {
            const counts = check.independent && !check.superseded;
            const result = {
              passed: gt`passed`,
              failed: gt`failed`,
              warned: gt`warning`,
              pending: gt`pending`,
            }[check.result];
            return (
              <li key={check.key} className="flex items-start gap-1.5">
                <WorkToneIcon
                  className="mt-0.5"
                  tone={
                    !counts
                      ? "neutral"
                      : check.result === "failed"
                        ? "failure"
                        : check.result === "passed"
                          ? "passed"
                          : "live"
                  }
                />
                <span className="min-w-0 wrap-break-word">
                  {m(check.label)} {result} · {check.scope}
                  <span className="block text-2xs text-muted-foreground">
                    {[
                      ...(check.atMs === null ? [] : [formatTime(check.atMs)]),
                      ...(check.superseded ? [gt`Superseded: covers an earlier version`] : []),
                      ...(check.independent ? [] : [gt`The agent's own claim`]),
                      ...(counts ? [gt`Covers only this scope`] : []),
                    ].join(" · ")}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function Attempts({ run, gaps }: { run: WorkRun | undefined; gaps: WorkNode["gaps"] }) {
  const m = useMessages();
  const formatTime = useWorkTime();
  const attempts = run?.attempts ?? [];
  if (attempts.length < 2 && gaps.length === 0) return null;
  return (
    <Section title={<T>Attempts</T>}>
      <ul className="flex flex-col gap-0.5">
        {attempts.map((attempt) => (
          <li key={attempt.id}>
            <T>
              Attempt <Var>{attempt.ordinal}</Var> ·{" "}
              <Var>{m(WORK_ATTEMPT_LABELS[attempt.status])}</Var>
            </T>
            {attempt.startedAtMs === null ? null : (
              <span className="text-muted-foreground"> · {formatTime(attempt.startedAtMs)}</span>
            )}
          </li>
        ))}
      </ul>
      {gaps.map(({ kind, count }, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- gaps have no identity and never reorder
        <p key={index}>
          {kind === "earlier_step_attempts" ? (
            <T>
              Workflow step tried <Var>{count}</Var> times · Earlier details unavailable
            </T>
          ) : (
            <T>
              <Var>{count}</Var> attempts recorded · Earlier details unavailable
            </T>
          )}
        </p>
      ))}
    </Section>
  );
}

function Measures(props: {
  readonly graph: WorkGraph;
  readonly node: WorkNode;
  readonly onSelect: (key: string) => void;
}) {
  const { graph, node } = props;
  const gt = useGT();
  const m = useMessages();
  const nowMs = use(WorkNowContext);
  const formatTime = useWorkTime();
  const members = workBranch(graph, node.key);
  const agents = members.filter((member) => member.kind === "agent");
  if (agents.length < 2) return null;
  const runs = distinctWorkRuns(agents);
  const queue = measureWorkQueue(runs, nowMs);
  const requestedAtMs = Math.min(...runs.flatMap((run) => run.requestedAtMs ?? []));
  const rates = measureWorkRates({
    runs,
    snapshotMs: nowMs,
    // An agent known only by its summary may have run before what that summary names.
    complete: !graph.partial && runs.every((run) => run.attempts !== null),
    requestedAtMs: Number.isFinite(requestedAtMs) ? requestedAtMs : null,
  });
  const spans = rankWorkSpans(
    graph,
    members.map((member) => member.key),
    nowMs,
  );
  const withoutRun = agents.filter((agent) => agent.runs.length === 0).length;
  const { current, previous } = rates;
  const failureRate = (window: typeof current) =>
    window.failureRate === null
      ? gt`Unavailable, nothing finished`
      : gt`${{ percent: Math.round(window.failureRate * 100) }}% (${{ failed: window.failed }} of ${{ ended: window.completed + window.failed }})`;
  const others = [
    current.cancelled > 0 ? gt`${{ count: current.cancelled }} cancelled` : null,
    current.interrupted > 0 ? gt`${{ count: current.interrupted }} interrupted` : null,
    current.rolledBack > 0 ? gt`${{ count: current.rolledBack }} rolled back` : null,
  ].filter((entry) => entry !== null);
  const list = (entries: typeof spans.waits) => (
    <ul className="flex flex-col">
      {entries.map(({ nodeKey, ms }) => (
        <li key={nodeKey}>
          <Button size="micro" variant="link" onClick={() => props.onSelect(nodeKey)}>
            <span dir="auto" className="max-w-40 truncate">
              {graph.nodes.get(nodeKey)?.title}
            </span>
            <span className="text-muted-foreground tabular-nums">{workAge(ms, m)}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
  return (
    <Section title={<T>Demand and failures</T>}>
      <Facts
        rows={[
          [gt`Active`, queue.active],
          [
            gt`Queued`,
            queue.oldestQueuedMs === null
              ? queue.queued
              : gt`${{ count: queue.queued }}, oldest ${{ age: workAge(queue.oldestQueuedMs, m) }}`,
          ],
          ...(queue.lastPosition === null
            ? []
            : [[gt`Queue position`, gt`up to ${{ position: queue.lastPosition }}`] as const]),
          [
            gt`Last 5 min`,
            gt`${{ started: current.started }} started, ${{ ended: current.completed + current.failed }} finished`,
          ],
          [gt`Failed runs`, failureRate(current)],
          ...(previous === null ? [] : [[gt`5 min before`, failureRate(previous)] as const]),
          ...(others.length === 0
            ? []
            : [[gt`Not counted as failures`, others.join(", ")] as const]),
        ]}
      />
      <p className="text-2xs text-pretty text-muted-foreground">
        {[
          gt`${{ count: runs.length }} runs, to ${{ time: formatTime(rates.endMs) }}`,
          ...(rates.partial ? [gt`Partial: earlier runs of unopened agents are not loaded`] : []),
          ...(rates.excluded > 0
            ? [gt`${{ count: rates.excluded }} left out for impossible times`]
            : []),
          ...(withoutRun > 0
            ? [
                gt`${plural(
                  { count: withoutRun },
                  {
                    one: part`${{ count: withoutRun }} agent has no run to count`,
                    other: part`${{ count: withoutRun }} agents have no run to count`,
                  },
                )}`,
              ]
            : []),
        ].join(" · ")}
      </p>
      {spans.waits.length > 0 ? (
        <div>
          <span className="text-muted-foreground">
            <T>Longest waits</T>
          </span>
          {list(spans.waits)}
        </div>
      ) : null}
      {spans.running.length > 0 ? (
        <div>
          <span className="text-muted-foreground">
            <T>Longest running</T>
          </span>
          {list(spans.running)}
        </div>
      ) : null}
    </Section>
  );
}

function HostPressureFacts({ host }: { host: WorkHost }) {
  const gt = useGT();
  const m = useMessages();
  const labels = { cpu: gt`CPU`, memory: gt`Memory`, io: gt`Disk activity`, disk: gt`Disk space` };
  return (
    <Section title={host.label === null ? <T>Computer</T> : <bdi>{host.label}</bdi>}>
      <Facts
        rows={PRESSURE_ORDER.map((kind) => [
          labels[kind],
          <span
            key={kind}
            className={
              host.pressure[kind].kind === "measured" && host.pressure[kind].level === "severe"
                ? "font-medium text-destructive-foreground"
                : undefined
            }
          >
            {workPressureLabel(host.pressure[kind], m)}
          </span>,
        ])}
      />
      {host.snapshot}
      <p className="text-2xs text-pretty text-muted-foreground">
        <T>Shared by everything on this computer, not caused by any one agent.</T>
      </p>
    </Section>
  );
}

/** Timing and evidence for the selected work, with links to where it can be steered. */
export function WorkInspector(props: WorkInspectorProps) {
  const { graph, node, reading, connected, diagnostics } = props;
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const nowMs = use(WorkNowContext);
  const formatTime = useWorkTime();
  const run = currentWorkRun(node);
  // Running time counts only to the last moment the agent's own updates were trusted.
  const asOfMs = reading?.kind === "uncertain" ? (reading.lastTrustedMs ?? nowMs) : nowMs;
  const delay = run === undefined ? null : measureRunDelay(run, asOfMs);
  const lookupEnvironmentId = run?.environmentId ?? node.target?.environmentId;
  const availability =
    lookupEnvironmentId === undefined ? "hidden" : diagnostics.availability(lookupEnvironmentId);
  const agent = agentName(node);
  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 bg-background p-3 text-xs"
    >
      <header className="flex flex-col gap-1">
        <h3 id={headingId} className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
          <T>Timing and evidence</T>
        </h3>
        <p className="wrap-break-word">
          <bdi className="font-medium">{node.title}</bdi>
          {` · ${m(WORK_RELATION_LABELS[node.relation])}`}
          {agent === null ? null : ` · ${agent}`}
        </p>
        <p className="wrap-break-word">{workStateLabel(node, m)}</p>
        <WorkReadingText reading={reading} />
        <div className="flex flex-wrap gap-1.5 pt-1 empty:hidden">
          {node.target === null ? null : (
            <Button size="xs" variant="outline" onClick={() => props.onOpenThread(node)}>
              {node.questions.length > 0 ? <T>Answer in the thread</T> : <T>Open thread</T>}
            </Button>
          )}
          {props.onReturn === undefined ? null : (
            <Button size="xs" variant="ghost" onClick={props.onReturn}>
              <T>Back to graph</T>
            </Button>
          )}
        </div>
      </header>
      {node.questions.length === 0 ? null : (
        <Section title={<T>Needs you</T>}>
          <ul>
            {node.questions.map((question) => (
              <li key={question.key}>
                {question.kind === "approval" ? <T>An approval</T> : <T>A question</T>}
                {question.askedAtMs === null
                  ? null
                  : ` · ${gt`asked ${{ time: formatTime(question.askedAtMs) }}`}`}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {node.failure === null ? null : (
        <Section title={<T>Recorded failure</T>}>
          <p dir="auto" className="line-clamp-6 wrap-break-word whitespace-pre-wrap">
            {node.failure}
          </p>
          {node.failureClass === null ? null : (
            <p className="text-muted-foreground">
              <T>
                Recorded category: <Var>{m(WORK_FAILURE_CLASS_LABELS[node.failureClass])}</Var>
              </T>
            </p>
          )}
        </Section>
      )}
      {delay === null ? null : (
        <Section title={<T>Timing</T>}>
          <Facts
            rows={[
              [
                gt`Request to start`,
                delay.requestToStartMs === null
                  ? gt`Not established`
                  : formatDuration(delay.requestToStartMs, m),
              ],
              [
                gt`Running time`,
                delay.executionMs === null
                  ? gt`Not established`
                  : formatDuration(delay.executionMs, m),
              ],
              ...(node.runs.length > 1
                ? [[gt`Runs in this request`, node.runs.length] as const]
                : []),
            ]}
          />
        </Section>
      )}
      <Evidence node={node} />
      <Attempts run={run} gaps={node.gaps} />
      <Measures graph={graph} node={node} onSelect={props.onSelect} />
      {node.key === graph.leadKey ? <HostPressureFacts host={props.host} /> : null}
      <RunDiagnosticsSection
        key={JSON.stringify([node.key, run?.runId, connected, availability])}
        node={node}
        run={run}
        connected={connected}
        availability={availability}
        lookupClient={diagnostics.lookupClient}
      />
      {props.onOpenEnvironmentDiagnostics === undefined ? null : (
        <div>
          <Button size="xs" variant="ghost" onClick={props.onOpenEnvironmentDiagnostics}>
            <T>Environment diagnostics</T>
          </Button>
        </div>
      )}
    </section>
  );
}
