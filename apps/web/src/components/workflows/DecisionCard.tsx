import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { T, useMessages, Var } from "gt-react";

import { cn } from "../../lib/utils";
import {
  buildSafeSourceTarget,
  formatDecisionCountLine,
  formatTraceStepSummary,
  type DecisionCardData,
  type DecisionConflict,
  type DecisionItem,
  type DecisionSource,
} from "./decisionCard.logic";
import type { CardSourceFile } from "./workflowCardSources";

const QUOTE_PREVIEW_MAX = 160;

const previewQuote = (quote: string): string => {
  const trimmed = quote
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .trim();
  if (trimmed.length <= QUOTE_PREVIEW_MAX) return trimmed;
  return `${trimmed.slice(0, QUOTE_PREVIEW_MAX - 1)}…`;
};

function SourceList({
  projectRoot,
  sources,
  onOpenSource,
}: {
  readonly projectRoot: string;
  readonly sources: ReadonlyArray<DecisionSource>;
  readonly onOpenSource: (source: CardSourceFile, opener: HTMLElement | null) => void;
}) {
  if (sources.length === 0) return null;
  return (
    <ul className="mt-1.5 space-y-1">
      {sources.map((source) => {
        const target = buildSafeSourceTarget(projectRoot, source.path, source.quote);
        return (
          <li
            key={`${source.path}\0${source.quote}`}
            className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
          >
            {target !== null ? (
              <button
                type="button"
                data-decision-source={source.path}
                className="inline-flex max-w-full cursor-pointer items-center rounded-sm border bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                onClick={(event) => onOpenSource(target, event.currentTarget)}
              >
                <span className="truncate">{source.path}</span>
              </button>
            ) : (
              <span
                data-decision-source-inert={source.path}
                className="inline-flex max-w-full items-center rounded-sm border border-dashed px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
              >
                <span className="truncate">{source.path}</span>
              </span>
            )}
            {source.quote ? (
              <span className="min-w-0 break-words">“{previewQuote(source.quote)}”</span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function ItemList({
  projectRoot,
  items,
  onOpenSource,
}: {
  readonly projectRoot: string;
  readonly items: ReadonlyArray<DecisionItem>;
  readonly onOpenSource: (source: CardSourceFile, opener: HTMLElement | null) => void;
}) {
  return (
    <ul className="mt-2 space-y-2.5">
      {items.map((item) => (
        <li
          key={`${item.status}\0${item.topic}\0${item.statement}`}
          className="rounded-md border bg-card/50 px-3 py-2 text-sm"
        >
          <p className="font-medium text-foreground">{item.topic}</p>
          <p className="mt-0.5 break-words text-muted-foreground">{item.statement}</p>
          <SourceList
            projectRoot={projectRoot}
            sources={item.sources}
            onOpenSource={onOpenSource}
          />
        </li>
      ))}
    </ul>
  );
}

function ConflictList({
  projectRoot,
  conflicts,
  onOpenSource,
}: {
  readonly projectRoot: string;
  readonly conflicts: ReadonlyArray<DecisionConflict>;
  readonly onOpenSource: (source: CardSourceFile, opener: HTMLElement | null) => void;
}) {
  return (
    <ul className="mt-2 space-y-2.5">
      {conflicts.map((conflict) => (
        <li
          key={`${conflict.claim}\0${conflict.claimSource}\0${conflict.truth}`}
          className="rounded-md border bg-card/50 px-3 py-2 text-sm"
        >
          <p className="font-medium text-foreground">
            {conflict.claim}
            {conflict.claimSource ? (
              <span className="ml-1.5 font-normal text-xs text-muted-foreground">
                ({conflict.claimSource})
              </span>
            ) : null}
          </p>
          <p className="mt-0.5 break-words text-muted-foreground">{conflict.truth}</p>
          <SourceList
            projectRoot={projectRoot}
            sources={conflict.sources}
            onOpenSource={onOpenSource}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * Structured human-decision card for `bot-team-decision` (Option B narrowed).
 * Renders all agent-authored strings as plain React text nodes (no Markdown parsing or link
 * injection), puts `Waiting on you` expanded first, folds background sections and `Run trace`,
 * and opens verified relative source chips in the quote-highlighted file viewer.
 */
export function DecisionCard({
  decision,
  steps,
  onOpenSource,
}: {
  readonly decision: DecisionCardData;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly onOpenSource: (source: CardSourceFile, opener: HTMLElement | null) => void;
}) {
  const m = useMessages();
  const waiting = decision.items.filter((item) => item.status === "waiting");
  const approved = decision.items.filter((item) => item.status === "approved");
  const open = decision.items.filter((item) => item.status === "open");
  const traceSteps = steps.filter((step) => step.kind !== "ask");

  return (
    <div className="mt-2 space-y-3" data-decision-card="true">
      {decision.note !== null ? (
        <div
          role="note"
          data-decision-note="true"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
        >
          {decision.note}
        </div>
      ) : null}

      <p
        data-decision-counts="true"
        className="rounded-md bg-muted/50 px-3 py-1.5 text-xs font-medium text-foreground"
      >
        {formatDecisionCountLine(decision.counts)}
      </p>

      <section data-decision-section="waiting">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-foreground">
          <T context="decision card section: items awaiting jbk">
            Waiting on you (<Var>{waiting.length}</Var>)
          </T>
        </h4>
        {waiting.length > 0 ? (
          <ItemList
            projectRoot={decision.projectRoot}
            items={waiting}
            onOpenSource={onOpenSource}
          />
        ) : (
          <p className="mt-1 text-xs text-muted-foreground">
            <T>No items currently waiting on you.</T>
          </p>
        )}
      </section>

      {approved.length > 0 ? (
        <details data-decision-section="approved" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            <T context="decision card folded section: already approved items">
              Approved, stays as it is (<Var>{approved.length}</Var>)
            </T>
          </summary>
          <ItemList
            projectRoot={decision.projectRoot}
            items={approved}
            onOpenSource={onOpenSource}
          />
        </details>
      ) : null}

      {open.length > 0 ? (
        <details data-decision-section="open" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            <T context="decision card folded section: open questions">
              Open questions (<Var>{open.length}</Var>)
            </T>
          </summary>
          <ItemList projectRoot={decision.projectRoot} items={open} onOpenSource={onOpenSource} />
        </details>
      ) : null}

      {decision.conflicts.length > 0 ? (
        <details data-decision-section="conflicts" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            <T context="decision card folded section: conflicts found">
              Conflicts (<Var>{decision.conflicts.length}</Var>)
            </T>
          </summary>
          <ConflictList
            projectRoot={decision.projectRoot}
            conflicts={decision.conflicts}
            onOpenSource={onOpenSource}
          />
        </details>
      ) : null}

      {decision.unverified.length > 0 ? (
        <details data-decision-section="unverified" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            <T context="decision card folded section: items not verified">
              Not verified (<Var>{decision.unverified.length}</Var>)
            </T>
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
            {decision.unverified.map((entry) => (
              <li key={entry} className="break-words">
                {entry}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {decision.summary !== "" ? (
        <details data-decision-section="summary" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-foreground">
            <T context="decision card folded section: coordinator prose summary">
              Coordinator summary
            </T>
          </summary>
          <p className="mt-2 break-words text-xs text-muted-foreground">{decision.summary}</p>
        </details>
      ) : null}

      {traceSteps.length > 0 ? (
        <details data-decision-section="trace" className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
            <T context="decision card folded section: workflow run trace">
              Run trace (<Var>{traceSteps.length}</Var>)
            </T>
          </summary>
          <ul className="mt-2 space-y-1 text-xs">
            {traceSteps.map((step) => (
              <li key={step.name} className="flex min-w-0 gap-2">
                <span
                  className={cn(
                    "w-24 shrink-0 truncate font-medium",
                    step.status === "failed" && "text-destructive-foreground",
                  )}
                >
                  {step.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {formatTraceStepSummary(step, m)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <p className="text-xs text-muted-foreground">
        <T>Hold ends this run. Nothing in the pilot changes a production file.</T>
      </p>
    </div>
  );
}
