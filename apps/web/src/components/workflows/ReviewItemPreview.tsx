import type { WorkflowReviewMark } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ComponentProps, lazy, Suspense, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import type { ReviewCardItem } from "./reviewCard.logic";
import { formatReviewMarkLocation, parseReviewMarkSeconds } from "./reviewItemPreview.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const NOOP = () => undefined;

const MARK_VARIANT = {
  info: "secondary",
  warn: "warning",
  fail: "error",
} as const;

type FilePreviewProps = ComponentProps<typeof FilePreviewPanel>;

export type ReviewItemPreviewProps = Omit<
  FilePreviewProps,
  "openInShortcutEnabled" | "onPendingChange"
> & {
  readonly previewKey: string;
  readonly beforeFilePending?: boolean;
  readonly item: ReviewCardItem | null;
};

export function ReviewItemPreview(props: ReviewItemPreviewProps) {
  const { previewKey, beforeFilePending, item, ...fileProps } = props;
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [compare, setCompare] = useState(false);
  const [activeMarkIndex, setActiveMarkIndex] = useState<number | null>(null);
  const [seenPath, setSeenPath] = useState(fileProps.relativePath);
  if (fileProps.relativePath !== seenPath) {
    setSeenPath(fileProps.relativePath);
    if (compare) setCompare(false);
    if (activeMarkIndex !== null) setActiveMarkIndex(null);
  }

  const beforePath = item?.before;
  const canCompare = beforePath !== undefined && item?.beforeSafe === true;
  const unsafeBefore = beforePath !== undefined && item?.beforeSafe === false;
  const marks = item?.marks ?? [];
  const showCompare = compare && canCompare;

  const seekMark = (mark: WorkflowReviewMark, index: number) => {
    setActiveMarkIndex(index);
    const seconds = parseReviewMarkSeconds(mark);
    if (seconds === null || containerRef.current === null) return;
    for (const media of containerRef.current.querySelectorAll("video, audio")) {
      if (media instanceof HTMLMediaElement) {
        media.currentTime = seconds;
      }
    }
  };

  return (
    <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {(canCompare || unsafeBefore || marks.length > 0) && (
        <div
          data-review-item-toolbar="true"
          className="flex shrink-0 flex-col gap-1.5 border-b bg-muted/30 px-3 py-1.5"
        >
          {(canCompare || unsafeBefore) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="truncate font-mono text-2xs text-muted-foreground">
                {gt`Before: ${beforePath}`}
              </span>
              {unsafeBefore ? (
                <Badge size="sm" variant="error">
                  {gt`Unsafe before path`}
                </Badge>
              ) : (
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="xs"
                    variant={showCompare ? "ghost" : "outline"}
                    onClick={() => setCompare(false)}
                  >
                    {gt`After`}
                  </Button>
                  <Button
                    size="xs"
                    variant={showCompare ? "outline" : "ghost"}
                    onClick={() => setCompare(true)}
                  >
                    {gt`Before / After`}
                  </Button>
                </div>
              )}
            </div>
          )}
          {marks.length > 0 && (
            <ul aria-label={gt`Review markers`} className="flex flex-wrap items-center gap-1.5">
              {marks.map((mark, index) => {
                const loc = formatReviewMarkLocation(mark);
                const selected = activeMarkIndex === index;
                return (
                  <li key={`${loc ?? index}:${mark.label}`} className="max-w-full">
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => seekMark(mark, index)}
                      className={cn(
                        "inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm border px-1.5 py-0.5 text-xs transition-colors",
                        selected
                          ? "border-ring bg-accent text-accent-foreground"
                          : "bg-background hover:bg-muted",
                      )}
                    >
                      <Badge size="sm" variant={MARK_VARIANT[mark.severity]}>
                        {mark.severity}
                      </Badge>
                      {loc && (
                        <span className="font-mono text-2xs text-muted-foreground">{loc}</span>
                      )}
                      <span className="truncate">{mark.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <div className={cn("flex min-h-0 min-w-0 flex-1", showCompare && "divide-x")}>
        {showCompare && beforePath !== undefined && (
          <div data-review-compare-before="true" className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="shrink-0 border-b bg-muted/20 px-2.5 py-1 text-2xs font-medium text-muted-foreground">
              {gt`Before`} · <span className="font-mono">{beforePath}</span>
            </div>
            <Suspense fallback={null}>
              <FilePreviewPanel
                {...fileProps}
                key={`${previewKey}:before:${beforePath}`}
                openInShortcutEnabled={false}
                relativePath={beforePath.replaceAll("\\", "/")}
                revealLine={null}
                revealRequestId={0}
                onNavigateFolder={NOOP}
                folderTrail={undefined}
                onPendingChange={NOOP}
                selectedFilePending={beforeFilePending ?? false}
              />
            </Suspense>
          </div>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {showCompare && (
            <div className="shrink-0 border-b bg-muted/20 px-2.5 py-1 text-2xs font-medium text-muted-foreground">
              {gt`After`} · <span className="font-mono">{fileProps.relativePath}</span>
            </div>
          )}
          <Suspense fallback={null}>
            <FilePreviewPanel
              {...fileProps}
              key={previewKey}
              openInShortcutEnabled
              onPendingChange={NOOP}
            />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
