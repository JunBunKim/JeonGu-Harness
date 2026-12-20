import { useGT } from "gt-react";
import { type ComponentProps, lazy, Suspense, useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import type { ReviewCardItem } from "./reviewCard.logic";
import { formatReviewMarkLocation, parseReviewMarkSeconds } from "./reviewItemPreview.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const NOOP = () => undefined;
const MARK_VARIANT = { info: "secondary", warn: "warning", fail: "error" } as const;
const BEFORE_DEFAULTS = {
  openInShortcutEnabled: false,
  revealLine: null,
  revealRequestId: 0,
  onNavigateFolder: NOOP,
  folderTrail: undefined,
  onPendingChange: NOOP,
} as const;
const PANE_HDR =
  "shrink-0 border-b bg-muted/20 px-2.5 py-1 text-2xs font-medium text-muted-foreground";
const CHIP =
  "inline-flex max-w-full items-center gap-1 rounded-sm border px-1.5 py-0.5 text-xs transition-colors";
const TONE = [
  "cursor-not-allowed bg-muted/40 text-muted-foreground opacity-70",
  "cursor-pointer border-ring bg-accent text-accent-foreground",
  "cursor-pointer bg-background hover:bg-muted",
] as const;

export function ReviewItemPreview({
  previewKey,
  beforeFilePending,
  item,
  ...fileProps
}: ComponentProps<typeof FilePreviewPanel> & {
  previewKey: string;
  beforeFilePending?: boolean;
  item: ReviewCardItem | null;
}) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [compare, setCompare] = useState(false);
  const [seek, setSeek] = useState<{ index: number; seconds: number; req: number } | null>(null);
  const identity = `${fileProps.relativePath}\0${item?.id ?? ""}`;
  const [seenKey, setSeenKey] = useState(identity);
  if (identity !== seenKey) {
    setSeenKey(identity);
    if (compare) setCompare(false);
    if (seek !== null) setSeek(null);
  }
  const beforePath = item?.before;
  const [canCompare, unsafeBefore] = [
    Boolean(beforePath && item?.beforeSafe),
    Boolean(beforePath && item?.beforeSafe === false),
  ];
  const [marks, showCompare] = [item?.marks ?? [], compare && canCompare];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes imperative DOM media currentTime across delayed mounts, src updates, and loadedmetadata.
  useEffect(() => {
    const root = containerRef.current;
    if (!seek || !root) return;
    const applied = new WeakMap<HTMLMediaElement, string>();
    const srcOf = (el: HTMLMediaElement) => el.currentSrc || el.getAttribute("src") || "";
    const apply = (el: EventTarget | null, force = false) => {
      if (!(el instanceof HTMLMediaElement) || el.readyState < 1) return;
      const src = srcOf(el);
      if (!force && applied.get(el) === src) return;
      el.currentTime = seek.seconds;
      applied.set(el, src);
    };
    const syncAll = () => root.querySelectorAll("video, audio").forEach((el) => apply(el));
    const onLoaded = (ev: Event) => apply(ev.target, true);
    syncAll();
    root.addEventListener("loadedmetadata", onLoaded, true);
    const observer = new MutationObserver(syncAll);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
    return () => {
      root.removeEventListener("loadedmetadata", onLoaded, true);
      observer.disconnect();
    };
  }, [seek]);

  const mkPane = (
    label: string,
    path: string | null,
    extra?: Partial<ComponentProps<typeof FilePreviewPanel>>,
    sfx = "",
  ) => (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {showCompare && (
        <div className={PANE_HDR}>
          {label} · <span className="font-mono">{path}</span>
        </div>
      )}
      <Suspense fallback={null}>
        <FilePreviewPanel {...fileProps} {...extra} key={`${previewKey}${sfx}`} />
      </Suspense>
    </div>
  );
  return (
    <div ref={containerRef} className="@container flex min-h-0 min-w-0 flex-1 flex-col">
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
                <Badge size="sm" variant="error">{gt`Unsafe before path`}</Badge>
              ) : (
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="xs"
                    variant={showCompare ? "ghost" : "outline"}
                    onClick={() => setCompare(false)}
                  >{gt`After`}</Button>
                  <Button
                    size="xs"
                    variant={showCompare ? "outline" : "ghost"}
                    onClick={() => setCompare(true)}
                  >{gt`Before / After`}</Button>
                </div>
              )}
            </div>
          )}
          {marks.length > 0 && (
            <ul
              aria-label={gt`Review markers`}
              className="flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto"
            >
              {marks.map((mark, index) => {
                const [loc, secs] = [formatReviewMarkLocation(mark), parseReviewMarkSeconds(mark)];
                const selected = secs !== null && seek?.index === index;
                return (
                  <li key={`${loc ?? index}:${mark.label}`} className="max-w-full">
                    <button
                      type="button"
                      disabled={secs === null}
                      aria-pressed={selected}
                      onClick={() =>
                        secs !== null &&
                        setSeek((p) => ({ index, seconds: secs, req: (p?.req ?? 0) + 1 }))
                      }
                      className={cn(CHIP, secs === null ? TONE[0] : selected ? TONE[1] : TONE[2])}
                    >
                      <Badge size="sm" variant={MARK_VARIANT[mark.severity]}>
                        {mark.severity}
                      </Badge>
                      {loc && (
                        <span className="font-mono text-2xs text-muted-foreground">{loc}</span>
                      )}
                      <span className="truncate">{mark.label}</span>
                      {secs === null && (
                        <span className="text-2xs text-muted-foreground">
                          {mark.frame !== undefined ? gt`(no timebase)` : gt`(not seekable)`}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1",
          showCompare &&
            "flex-col divide-y [&_aside]:hidden @[560px]:flex-row @[560px]:divide-x @[560px]:divide-y-0",
        )}
      >
        {showCompare &&
          beforePath &&
          mkPane(
            gt`Before`,
            beforePath,
            {
              ...BEFORE_DEFAULTS,
              relativePath: beforePath.replaceAll("\\", "/"),
              selectedFilePending: beforeFilePending ?? false,
            },
            `:before:${beforePath}`,
          )}
        {mkPane(gt`After`, fileProps.relativePath)}
      </div>
    </div>
  );
}
