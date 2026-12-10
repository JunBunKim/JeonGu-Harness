import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { cardSourceFile, useCardSources } from "./workflowCardSources";

// The file read is a double: the folder and name the card asks for, and the text it gets back.
const files = vi.hoisted(() => ({
  contents: {} as Record<string, string>,
  reads: [] as Array<{ cwd: string; relativePath: string | null }>,
}));
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: ((_environmentId: unknown, cwd: string, relativePath: string | null) => {
    files.reads.push({ cwd, relativePath });
    const contents = files.contents[`${cwd}/${relativePath}`];
    return {
      data:
        contents === undefined
          ? null
          : {
              relativePath,
              contents,
              byteLength: contents.length,
              truncated: false,
            },
      error: contents === undefined ? `'${relativePath}' does not exist.` : null,
      isPending: false,
      readError: null,
      isNotFile: false,
      isFile: contents !== undefined,
      refresh: () => {},
    };
  }) as never,
}));

const environmentId = EnvironmentId.make("laptop");

/** The card's body as the Workflows page draws it: the real ChatMarkdown, with no thread. */
function Card({ text }: { readonly text: string }) {
  const sources = useCardSources(environmentId);
  return (
    <div className="relative flex h-96 flex-col">
      <div inert={sources.isOpen} onClickCapture={sources.onClickCapture}>
        <ChatMarkdown text={text} cwd={undefined} />
      </div>
      {sources.viewer}
    </div>
  );
}

// What lib/card.mjs writes for a source: the project-relative path as text, the absolute path as target.
const BODY = [
  "**Items**",
  "",
  "- **Zoom.** Settled.",
  '  - [beats/b03/PICKUP.md](<C:/Users/me/My Project/beats/b03/PICKUP.md>) "zoom holds"',
  '  - [C:/Users/me/My Project/notes/camera.md](<C:/Users/me/My Project/notes/camera.md>) "camera waits"',
  "  - [/srv/project/notes/blur.md](</srv/project/notes/blur.md>)",
].join("\n");

const chips = () => [
  ...document.querySelectorAll<HTMLElement>("button[data-markdown-copy],a[data-markdown-copy]"),
];

describe("workflow card sources", () => {
  it("opens a source chip's file over the card, for relative and absolute links, and goes back", async () => {
    files.contents = {
      "C:/Users/me/My Project/beats/b03/PICKUP.md": "PICKUP: the zoom holds at 1.2x.",
      "C:/Users/me/My Project/notes/camera.md": "CAMERA: the move waits on jbk.",
      "/srv/project/notes/blur.md": "BLUR: not decided.",
    };
    files.reads = [];
    await using screen = await render(<Card text={BODY} />);
    await expect.poll(() => chips().length).toBe(3);

    const [relative, absolute, posix] = chips();
    await userEvent.click(relative!);
    await expect.element(screen.getByText("PICKUP: the zoom holds at 1.2x.")).toBeVisible();
    expect(files.reads.at(-1)).toEqual({
      cwd: "C:/Users/me/My Project/beats/b03",
      relativePath: "PICKUP.md",
    });
    // No native file menu stood in for the file.
    expect(document.querySelector("[role=menu]")).toBeNull();

    await screen.getByRole("button", { name: /Back to question/ }).click();
    await expect.poll(() => document.body.textContent?.includes("PICKUP: the zoom")).toBe(false);
    await expect.poll(() => document.activeElement).toBe(relative);

    await userEvent.click(absolute!);
    await expect.element(screen.getByText("CAMERA: the move waits on jbk.")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.body.textContent?.includes("CAMERA: the move")).toBe(false);

    await userEvent.click(posix!);
    await expect.element(screen.getByText("BLUR: not decided.")).toBeVisible();
    expect(files.reads.at(-1)).toEqual({ cwd: "/srv/project/notes", relativePath: "blur.md" });
  });

  it("says when the file cannot be read", async () => {
    files.contents = {};
    await using screen = await render(
      <Card text={"- [gone.md](<C:/Users/me/My Project/gone.md>)"} />,
    );
    await expect.poll(() => chips().length).toBe(1);
    await userEvent.click(chips()[0]!);
    await expect.element(screen.getByText("'gone.md' does not exist.")).toBeVisible();
  });

  it("leaves anything that is not a file link to the chip as upstream made it", () => {
    expect(cardSourceFile(null)).toBeNull();
    expect(cardSourceFile("")).toBeNull();
    expect(cardSourceFile("plain words")).toBeNull();
    expect(cardSourceFile("[site](https://example.com/a.md)")).toBeNull();
    expect(cardSourceFile("[rel](beats/b03/PICKUP.md)")).toBeNull();
    expect(cardSourceFile("[x](<C:/proj/>)")).toBeNull();
    expect(cardSourceFile("[a.md](<C:/proj/a.md>)")).toEqual({
      path: "C:/proj/a.md",
      cwd: "C:/proj",
      relativePath: "a.md",
    });
    expect(cardSourceFile("[a.md](C:\\proj\\sub\\a.md#L3)")).toEqual({
      path: "C:/proj/sub/a.md",
      cwd: "C:/proj/sub",
      relativePath: "a.md",
    });
  });
});
