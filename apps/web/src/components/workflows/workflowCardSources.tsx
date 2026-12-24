import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import { findQuoteRange } from "./decisionCard.logic";

// A card on the Workflows page has no thread, so its file chips have no way to open a file: they
// only offer the native menu. A source the card cites opens here instead, over the card. The chip is
// found by the markdown it copies (`data-markdown-copy`, which ChatMarkdown writes on every file
// chip); a chip without it, or with a target that is not an absolute file path, is left as it is.

export interface CardSourceFile {
  /** The absolute path, with forward slashes. */
  readonly path: string;
  readonly cwd: string;
  readonly relativePath: string;
  /** Optional verified quote to highlight inside the opened file. */
  readonly quote?: string;
}

const LINK_TARGET = /\]\(\s*(?:<([^<>]+)>|([^\s()<>]+))\s*\)$/;
const ABSOLUTE = /^(?:[A-Za-z]:\/|\/(?!\/))/;

/** The file a source chip's markdown links to, or null when it does not name one. */
export function cardSourceFile(copyMarkdown: string | null): CardSourceFile | null {
  const match = copyMarkdown === null ? null : LINK_TARGET.exec(copyMarkdown.trim());
  if (match === null) return null;
  const target = (match[1] ?? match[2] ?? "").trim().replace(/#.*$/, "").replaceAll("\\", "/");
  if (!ABSOLUTE.test(target)) return null;
  const slash = target.lastIndexOf("/");
  const relativePath = target.slice(slash + 1);
  if (relativePath === "") return null;
  const folder = target.slice(0, slash);
  const cwd = folder === "" ? "/" : /^[A-Za-z]:$/.test(folder) ? `${folder}/` : folder;
  return { path: target, cwd, relativePath };
}

const FILE_CHIP = "a[data-markdown-copy],button[data-markdown-copy]";

/** A source file as the viewer shows it: its text, or why there is none yet. */
export interface CardSourceRead {
  readonly data: { readonly contents: string } | null;
  readonly error: string | null;
}

/** Reads the opened source and hands the result to `children`. */
export type CardSourceReader = ComponentType<{
  readonly environmentId: EnvironmentId;
  readonly file: CardSourceFile;
  readonly children: (read: CardSourceRead) => ReactNode;
}>;

/** Reads the source from the environment's project files. */
function ProjectSourceReader(props: {
  readonly environmentId: EnvironmentId;
  readonly file: CardSourceFile;
  readonly children: (read: CardSourceRead) => ReactNode;
}) {
  return props.children(
    useProjectFileQuery(props.environmentId, props.file.cwd, props.file.relativePath),
  );
}

/**
 * Opens a card's source chips over the card. Put `onClickCapture` on the element around the
 * card's markdown, `viewer` inside the card's positioned box, and make the card inert while
 * `isOpen`.
 */
export function useCardSources(
  environmentId: EnvironmentId,
  Reader: CardSourceReader = ProjectSourceReader,
): {
  readonly onClickCapture: (event: React.MouseEvent<HTMLElement>) => void;
  readonly openSource: (source: CardSourceFile, opener: HTMLElement | null) => void;
  readonly viewer: ReactNode;
  readonly isOpen: boolean;
} {
  const [file, setFile] = useState<CardSourceFile | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openSource = (source: CardSourceFile, openerEl: HTMLElement | null) => {
    opener.current = openerEl;
    setFile(source);
  };
  const onClickCapture = (event: React.MouseEvent<HTMLElement>) => {
    // Modified clicks keep whatever the chip does with them.
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    const chip = event.target instanceof Element ? event.target.closest(FILE_CHIP) : null;
    if (!(chip instanceof HTMLElement) || !event.currentTarget.contains(chip)) return;
    const source = cardSourceFile(chip.getAttribute("data-markdown-copy"));
    if (source === null) return;
    event.preventDefault();
    event.stopPropagation();
    openSource(source, chip);
  };
  const close = () => {
    // The card stops being inert in this render, so the chip can take focus back right after it.
    flushSync(() => setFile(null));
    opener.current?.focus();
  };
  return {
    onClickCapture,
    openSource,
    viewer:
      file === null ? null : (
        <Reader key={`${file.path}:${file.quote ?? ""}`} environmentId={environmentId} file={file}>
          {(read) => <CardSourceViewer file={file} read={read} onBack={close} />}
        </Reader>
      ),
    isOpen: file !== null,
  };
}

function CardSourceViewer({
  file,
  read,
  onBack,
}: {
  readonly file: CardSourceFile;
  readonly read: CardSourceRead;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const markRef = useRef<HTMLElement | null>(null);
  const match =
    read.data !== null && typeof file.quote === "string" && file.quote.trim() !== ""
      ? findQuoteRange(read.data.contents, file.quote)
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the highlighted quote DOM node into view when the opened source match changes
  useEffect(() => {
    if (match !== null && typeof markRef.current?.scrollIntoView === "function") {
      markRef.current.scrollIntoView({ block: "center" });
    }
  }, [match]);
  return (
    // A dialog keeps its keys: the queue's own shortcuts wait until the file is closed.
    <div
      role="dialog"
      aria-label={gt`Linked item`}
      className="absolute inset-0 isolate z-20 flex flex-col bg-background"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        <Button size="compact" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          <T>Back to question</T>
          <Kbd>Esc</Kbd>
        </Button>
        <span dir="ltr" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {file.path}
        </span>
      </div>
      <div
        ref={(element) => element?.focus()}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto outline-none"
      >
        {read.data !== null ? (
          <pre className="px-4 py-3 font-mono text-xs break-words whitespace-pre-wrap">
            {match !== null ? (
              <>
                {read.data.contents.slice(0, match.start)}
                <mark
                  ref={markRef}
                  data-source-quote="true"
                  className="rounded-xs bg-warning/30 px-0.5 text-foreground"
                >
                  {read.data.contents.slice(match.start, match.end)}
                </mark>
                {read.data.contents.slice(match.end)}
              </>
            ) : (
              read.data.contents
            )}
          </pre>
        ) : read.error !== null ? (
          <p className="px-4 py-3 text-sm text-destructive-foreground">{read.error}</p>
        ) : (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        )}
      </div>
    </div>
  );
}
