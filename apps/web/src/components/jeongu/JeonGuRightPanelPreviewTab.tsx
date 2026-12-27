import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowOpenQuestion } from "@t3tools/contracts/workflow";
import { msg, T, useGT, useMessages } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useState } from "react";
import { DraftId } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { makeBotsPanelRef } from "../../rightPanelStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import {
  projectFileComparisonKey,
  useUnsavedProjectFileKeys,
} from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import * as Review from "../workflows/reviewCard.logic";
import { ReviewItemPreview } from "../workflows/ReviewItemPreview";
import { useLiveReviewCoverage } from "../workflows/useReviewCoverageTracker";
import { workflowInboxDraftKey } from "../workflows/workflowInbox.logic";

export type PreviewContext = {
  environmentId: EnvironmentId | null;
  question?: WorkflowOpenQuestion | null;
  itemRequest?: { id?: string; nonce: number } | null;
  onTagItem?: (label: string) => void;
};
const empty = (
  <p className="p-4 text-sm text-muted-foreground">
    <T>Select a run with review files to preview them here.</T>
  </p>
);
const ITEM_STATUS = {
  changed: msg({ context: "review file status since the last review" })`changed`,
  unchanged: msg({ context: "review file status since the last review" })`unchanged`,
  flagged: msg({ context: "review file status since the last review" })`flagged`,
} as const;

export function JeonGuRightPanelPreviewTab(p: PreviewContext) {
  const { environmentId, question: q, itemRequest } = p;
  if (!environmentId) return empty;
  const ask = q && workflowInboxDraftKey(q);
  const key = JSON.stringify([environmentId, ask, q?.askingId, itemRequest?.nonce]);
  return <LivePreview key={key} {...p} environmentId={environmentId} />;
}

function LivePreview(p: PreviewContext & { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, question, onTagItem } = p;
  useLiveReviewCoverage(environmentId);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const editors = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const unsaved = useUnsavedProjectFileKeys();
  const [selected, select] = useState(p.itemRequest?.id);
  const [delta, setDelta] = useState(true);
  const [expanded, expand] = useState(false);
  const [location, navigate] = useState<{ path: string; trail?: string } | null>(null);
  const review = Review.parseReviewCardData(question?.request);
  if (!question || !review) return empty;
  const { items, projectRoot: cwd } = review;
  const item = items.find((i) => i.id === selected) ?? Review.pickDefaultTagItem(items);
  if (!item) return empty;
  const path = Review.resolveSafeReviewFile(cwd, item.path)?.relativePath;
  const file = location?.path ?? path;
  const key = `${environmentId}:${cwd}:${workflowInboxDraftKey(question)}`;
  const title = location ? location.path || "/" : item.label;
  const dirty = new Set(
    [...unsaved].flatMap((key) => {
      const [env, root, rel] = key.split("\0");
      return env === environmentId && root && rel ? [projectFileComparisonKey(env, root, rel)] : [];
    }),
  );
  const pending = (rel: string) => dirty.has(projectFileComparisonKey(environmentId, cwd, rel));
  const preview =
    path && file !== undefined ? (
      <ReviewItemPreview
        previewKey={key}
        environmentId={environmentId}
        cwd={cwd}
        projectName={cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}
        threadRef={makeBotsPanelRef(environmentId, key)}
        composerDraftTarget={DraftId.make(`bots-review:${key}`)}
        keybindings={keybindings}
        availableEditors={editors?.availableEditors ?? []}
        openInShortcutEnabled
        relativePath={file}
        revealLine={null}
        revealRequestId={0}
        onOpenFile={(path) => navigate({ path })}
        onNavigateFolder={(path, trail) => navigate({ path, trail })}
        folderTrail={location?.trail}
        onPendingChange={() => undefined}
        selectedFilePending={pending(file)}
        beforeFilePending={!!item.before && pending(item.before)}
        workspaceMutationId={readWorkflowQuestion(question).revisionHash}
        item={file === path ? item : null}
      />
    ) : (
      <p className="p-4 text-sm">
        <T>Unsafe review path. Preview unavailable.</T>
      </p>
    );
  return (
    <>
      <div className="grid max-h-32 shrink-0 grid-cols-4 gap-1 overflow-y-auto p-2">
        {items.map((i, index) => (
          <button
            type="button"
            key={i.id}
            aria-pressed={item === i && !location}
            className={cn(
              "cursor-pointer rounded-md border p-1 text-xs hover:bg-muted aria-pressed:border-ring aria-pressed:bg-accent",
              delta && i.status === "unchanged" && "opacity-55",
            )}
            onClick={() => {
              select(i.id);
              navigate(null);
            }}
          >
            <span className="block truncate font-medium">{`#${index + 1} ${i.label}`}</span>
            {m(ITEM_STATUS[i.status])}
          </button>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b px-2 pb-2">
        <Button size="xs" variant="ghost" aria-pressed={delta} onClick={() => setDelta(!delta)}>
          {delta
            ? gt({ context: "toggle that fades review files that did not change" })`Delta on`
            : gt({ context: "toggle that fades review files that did not change" })`Delta off`}
        </Button>
        {onTagItem && !location && (
          <Button size="xs" variant="outline" onClick={() => onTagItem(item.label)}>
            <T context="button that mentions a review file in the reply">+ Tag</T>
          </Button>
        )}
        <div className="ml-auto truncate text-xs">{title}</div>
        {path && (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Expand fullscreen`}
            onClick={() => expand(true)}
          >
            <Maximize2Icon />
          </Button>
        )}
      </div>
      {expanded ? (
        <Dialog open onOpenChange={expand}>
          <DialogPopup className="h-[90dvh] max-w-[94vw]">
            <div className="truncate p-3 pr-12">
              <DialogTitle>{title}</DialogTitle>
            </div>
            {preview}
          </DialogPopup>
        </Dialog>
      ) : (
        preview
      )}
    </>
  );
}
