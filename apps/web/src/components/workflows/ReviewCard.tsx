import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { describeCheckout } from "@t3tools/client-runtime/state/project-grouping";
import { workflowRunProjectFolder } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { cn } from "~/lib/utils";
import {
  makeReviewPanelRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { useEnvironmentLabel } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import {
  activeReviewPanelTargetAtom,
  appendReviewCheckReviseNote,
  appendReviewItemTag,
  effectiveReviewCoverage,
  pickDefaultTagItem,
  REVIEW_CHECK_STATUS_LABEL,
  REVIEW_COVERAGE_META,
  REVIEW_ENFORCEMENT_LABEL,
  REVIEW_ITEM_STATUS_LABEL,
  REVIEW_PROVENANCE_META,
  resolveSafeReviewFile,
  reviewItemByPanelPathAtom,
  type ReviewCardData,
} from "./reviewCard.logic";

const ITEM_VARIANT = { changed: "info", flagged: "warning", unchanged: "secondary" } as const;
const CHECK_CLASS = {
  pass: "text-success",
  warn: "text-warning-foreground",
  fail: "text-destructive-foreground",
} as const;

function PathAction(p: { path: string; safe: boolean; onOpen: () => void }) {
  const gt = useGT();
  return p.safe ? (
    <button
      type="button"
      data-review-path={p.path}
      onClick={p.onOpen}
      className="inline-flex max-w-full cursor-pointer items-center rounded-sm border bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
    >
      <span className="truncate">{p.path}</span>
    </button>
  ) : (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
      <span
        data-review-unsafe-path={p.path}
        className="max-w-full truncate rounded-sm border border-dashed px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
      >
        {p.path}
      </span>
      <Badge size="sm" variant="error">
        {gt`Unsafe path`}
      </Badge>
    </span>
  );
}

const HEADING = "text-xs font-semibold uppercase tracking-wide";

/** Which project and computer a Bot review is for. An ordinary workflow's review shows nothing. */
export function ReviewProject(props: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun | null;
}) {
  const folder = workflowRunProjectFolder(props.run);
  return folder && <ReviewProjectLine environmentId={props.environmentId} folder={folder} />;
}

function ReviewProjectLine(props: { environmentId: EnvironmentId; folder: string }) {
  const gt = useGT();
  const groups = useSidebarProjectGroups();
  const computer = useEnvironmentLabel(props.environmentId);
  const project = describeCheckout(groups, props.environmentId, props.folder, computer);
  return (
    <p data-review-project className="text-sm font-medium wrap-anywhere text-foreground">
      {gt`Project: ${{ project }}`}
    </p>
  );
}

export function ReviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun | null;
  readonly runId: string;
  readonly questionName: string;
  readonly questionKey?: string;
  readonly review: ReviewCardData;
  readonly revisionHash: string | null;
  readonly note: string;
  readonly locked: boolean;
  readonly showTagShortcut?: boolean;
  readonly onInsertNote: (nextNote: string) => void;
  readonly coverageInvalidated: boolean;
  readonly onRehashStart: () => (nextRevisionHash: string) => void;
}) {
  const { environmentId, runId, questionName, review, revisionHash, note, locked } = props;
  const gt = useGT();
  const m = useMessages();
  const setActivePanelTarget = useAtomSet(activeReviewPanelTargetAtom);
  const setReviewItemByPanelPath = useAtomSet(reviewItemByPanelPathAtom);
  const canRehash = useAtomValue(
    serverEnvironment.rehashWorkflowQuestion.permissionAtom(environmentId),
  );
  const rehash = useAtomCommand(serverEnvironment.rehashWorkflowQuestion, {
    label: "workflow rehash question",
    reportFailure: false,
  });
  const [rehashing, setRehashing] = useState(false);
  const [rehashError, setRehashError] = useState<string | null>(null);
  const defaultTagId = pickDefaultTagItem(review.items)?.id ?? null;

  const openSafeFile = (rawPath: string, itemId?: string) => {
    const resolved = resolveSafeReviewFile(review.projectRoot, rawPath);
    if (!resolved) return;
    const qk = props.questionKey ?? `${runId}:${questionName}`;
    setActivePanelTarget({ environmentId, cwd: resolved.cwd, questionKey: qk });
    const ref = makeReviewPanelRef(environmentId, `${resolved.cwd}:${qk}`);
    useRightPanelStore.getState().openFile(ref, resolved.relativePath);
    const tid = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).activeSurfaceId;
    if (tid) {
      const k = `${environmentId}:${resolved.cwd}:${qk}`;
      setReviewItemByPanelPath((p) => ({ ...p, [k]: { ...p[k], [tid]: itemId ?? null } }));
    }
  };

  const handleRehash = async () => {
    if (rehashing || !canRehash || locked) return;
    setRehashing(true);
    setRehashError(null);
    const onRehashed = props.onRehashStart();
    const result = await rehash({ environmentId, input: { runId, name: questionName } });
    setRehashing(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      const rec =
        failure && typeof failure === "object" ? (failure as Record<string, unknown>) : null;
      const msg =
        (typeof rec?.problem === "string" && rec.problem) ||
        (typeof rec?.message === "string" && rec.message);
      setRehashError(msg || String(failure ?? gt`Could not refresh hash.`));
      return;
    }
    onRehashed(result.value.revisionHash);
  };

  return (
    <div className="mt-2 space-y-3" data-review-card="true">
      <ReviewProject environmentId={environmentId} run={props.run} />
      <div className="flex flex-wrap items-start justify-between gap-2 rounded-md bg-muted/50 px-3 py-2 text-xs">
        <p className="min-w-0 grow basis-48 break-words text-foreground">{review.summary}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          {revisionHash && (
            <span
              className="font-mono text-2xs text-muted-foreground"
              data-review-revision={revisionHash}
            >
              {gt`Displayed ${{ hash: revisionHash.slice(0, 8) }}`}
            </span>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={locked || rehashing || !canRehash}
            onClick={() => void handleRehash()}
          >
            <RefreshCwIcon aria-hidden />
            {rehashing ? gt`Refreshing…` : gt`Refresh hash`}
          </Button>
        </div>
      </div>
      {rehashError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {rehashError}
        </p>
      )}

      <section data-review-section="items">
        <h4 className={`${HEADING} text-foreground`}>{gt`Items (${review.items.length})`}</h4>
        <ul className="mt-1.5 space-y-2">
          {review.items.map((item) => (
            <li
              key={item.id}
              data-review-item={item.id}
              data-review-status={item.status}
              className={cn(
                "rounded-md border bg-card/50 px-3 py-2 text-sm",
                item.status === "unchanged" && "opacity-55",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{item.label}</span>
                  <Badge size="sm" variant={ITEM_VARIANT[item.status]}>
                    {m(REVIEW_ITEM_STATUS_LABEL[item.status])}
                  </Badge>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={locked}
                  onClick={() => props.onInsertNote(appendReviewItemTag(note, item))}
                >
                  {gt`+ Tag in note`}
                  {props.showTagShortcut && item.id === defaultTagId && <Kbd>T</Kbd>}
                </Button>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                <PathAction
                  path={item.path}
                  safe={item.pathSafe}
                  onOpen={() => openSafeFile(item.path, item.id)}
                />
                {item.targetPath !== undefined && (
                  <span className="inline-flex max-w-full flex-wrap items-center gap-1 font-mono text-2xs text-muted-foreground">
                    <span aria-hidden>-&gt;</span>
                    <span className="truncate" data-review-target-path={item.targetPath}>
                      {item.targetPath}
                    </span>
                    {!item.targetPathSafe && (
                      <Badge size="sm" variant="error">
                        {gt`Unsafe target`}
                      </Badge>
                    )}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {review.pinnedInputs.length > 0 && (
        <section data-review-section="pinned-inputs">
          <h4 className={`${HEADING} text-muted-foreground`}>
            {gt`Pinned inputs (${review.pinnedInputs.length})`}
          </h4>
          <ul className="mt-1 flex flex-wrap gap-1.5">
            {review.pinnedInputs.map((input) => (
              <li key={input.path} className="inline-flex items-center gap-1 text-xs">
                {input.label && <span className="text-muted-foreground">{input.label}:</span>}
                <PathAction
                  path={input.path}
                  safe={input.pathSafe}
                  onOpen={() => openSafeFile(input.path)}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {review.checks.length > 0 && (
        <section data-review-section="checks">
          <h4 className={`${HEADING} text-foreground`}>{gt`Checks (${review.checks.length})`}</h4>
          <ul className="mt-1.5 space-y-1.5">
            {review.checks.map((check, index) => {
              const prov = REVIEW_PROVENANCE_META[check.provenance];
              const tier = check.enforcementTier ?? (check.provenance === "cli" ? null : "unknown");
              const stale = rehashing || props.coverageInvalidated;
              const coverage =
                REVIEW_COVERAGE_META[effectiveReviewCoverage(check, revisionHash, stale)];
              return (
                <li
                  key={`${check.label}:${check.stepName ?? index}`}
                  className="rounded-md border bg-card/50 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className={cn("font-semibold uppercase", CHECK_CLASS[check.status])}>
                        {m(REVIEW_CHECK_STATUS_LABEL[check.status])}
                      </span>
                      <span className="font-medium text-foreground">{check.label}</span>
                      <Badge
                        size="sm"
                        variant={prov.variant}
                        data-review-provenance={check.provenance}
                      >
                        {m(prov.label)}
                      </Badge>
                      {tier && (
                        <Badge size="sm" variant="outline">
                          {m(REVIEW_ENFORCEMENT_LABEL[tier])}
                        </Badge>
                      )}
                      {check.freshThread === true && (
                        <Badge size="sm" variant="secondary">
                          {gt`Fresh thread`}
                        </Badge>
                      )}
                    </div>
                    {(check.status === "fail" || check.status === "warn") && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={locked}
                        onClick={() =>
                          props.onInsertNote(appendReviewCheckReviseNote(note, check, review.items))
                        }
                      >
                        {gt`Revise`}
                      </Button>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant={coverage.variant}>
                      {m(coverage.label)}
                    </Badge>
                    {check.checkedRevisionHash !== undefined && (
                      <span
                        className="font-mono text-2xs text-muted-foreground"
                        data-review-checked-revision={check.checkedRevisionHash}
                      >
                        {gt`Checked ${{ hash: check.checkedRevisionHash.slice(0, 8) }}`}
                      </span>
                    )}
                  </div>
                  {check.detail && (
                    <p className="mt-1 break-words text-muted-foreground">{check.detail}</p>
                  )}
                  {check.sourcePath !== undefined && (
                    <div className="mt-1">
                      <PathAction
                        path={check.sourcePath}
                        safe={check.sourcePathSafe}
                        onOpen={() => openSafeFile(check.sourcePath!)}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
