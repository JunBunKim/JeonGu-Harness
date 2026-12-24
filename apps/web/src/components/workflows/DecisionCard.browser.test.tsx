import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import f2e1Fixture from "./__fixtures__/f2e1DecisionFixture.json";
import { DecisionCard } from "./DecisionCard";
import { parseDecisionCardData, type DecisionCardData } from "./decisionCard.logic";
import { useCardSources, type CardSourceFile, type CardSourceRead } from "./workflowCardSources";

const MOCK_FILES = { map: new Map<string, string>() };

/** The opened source's text, by its path in the project; any other file gets a stand-in. */
function FixtureReader(props: {
  readonly file: CardSourceFile;
  readonly children: (read: CardSourceRead) => React.ReactNode;
}) {
  const relativePath = props.file.relativePath;
  const contents = MOCK_FILES.map.get(relativePath) ?? `File: ${relativePath}\nFallback content.`;
  return props.children({ data: { contents }, error: null });
}

function Harness({
  decision,
  steps,
}: {
  readonly decision: DecisionCardData;
  readonly steps: ReadonlyArray<WorkflowStep>;
}) {
  const sources = useCardSources(EnvironmentId.make("local"), FixtureReader);
  return (
    <div className="relative min-h-96">
      <div inert={sources.isOpen}>
        <DecisionCard decision={decision} steps={steps} onOpenSource={sources.openSource} />
      </div>
      {sources.viewer}
    </div>
  );
}

const makeTruncatedSteps = (): ReadonlyArray<WorkflowStep> => [
  {
    name: "project",
    kind: "step",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    startedAt: "2026-12-11T03:26:14.000Z",
    endedAt: "2026-12-11T03:26:14.100Z",
    result: { project: "C:/pilot/project" },
    said: null,
  },
  {
    name: "verify",
    kind: "step",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    startedAt: "2026-12-11T03:26:14.100Z",
    endedAt: "2026-12-11T03:26:14.500Z",
    result: `{"items":[${"a".repeat(8_300)}…`,
    said: null,
  },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values: ReadonlyArray<number>, p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

describe("DecisionCard", () => {
  it("renders hostile text literally with 0 links/chips while ChatMarkdown turns the same text into links", async () => {
    const hostile =
      "Check [click](C:/Windows/win.ini) and https://example.com and <img src=x> | &lt;";
    const hostileDecision: DecisionCardData = {
      version: 1,
      projectRoot: "C:/pilot/project",
      question: hostile,
      summary: hostile,
      note: null,
      counts: { waiting: 1, approved: 0, open: 0, conflicts: 0, unverified: 0, quotesChecked: 0 },
      items: [{ topic: hostile, status: "waiting", statement: hostile, sources: [] }],
      conflicts: [],
      unverified: [],
    };

    await using cardScreen = await render(<Harness decision={hostileDecision} steps={[]} />);
    const cardRoot = cardScreen.container.querySelector('[data-decision-card="true"]')!;
    expect(cardRoot.querySelectorAll("a").length).toBe(0);
    expect(cardRoot.querySelectorAll("img").length).toBe(0);
    expect(cardRoot.textContent).toContain("[click](C:/Windows/win.ini)");
    expect(cardRoot.textContent).toContain("https://example.com");
    expect(cardRoot.textContent).toContain("<img src=x>");
    expect(cardRoot.textContent).toContain("| &lt;");

    await using mdScreen = await render(<ChatMarkdown text={hostile} cwd={undefined} />);
    const mdLinks = mdScreen.container.querySelectorAll("a, button[data-markdown-copy]");
    expect(mdLinks.length).toBeGreaterThan(0);
  });

  it("opens valid relative chips with highlighted quote, keeps unsafe paths inert, shows note & 8K trace", async () => {
    const quoteText = "Keep the opening camera locked at 24mm.";
    MOCK_FILES.map.set(
      "beats/PICKUP.md",
      `# Pickup\n\nEarlier notes.\n${quoteText}\nMore text below.`,
    );
    const decision: DecisionCardData = {
      version: 1,
      projectRoot: "C:/pilot/project",
      question: "What can change?",
      summary: "Coordinator prose summary.",
      note: "An earlier answer from cli was not accepted, because only jbk's answer in the app counts.",
      counts: { waiting: 1, approved: 0, open: 0, conflicts: 0, unverified: 0, quotesChecked: 4 },
      items: [
        {
          topic: "Camera lens",
          status: "waiting",
          statement: "Decide whether to keep 24mm.",
          sources: [
            { path: "beats/PICKUP.md", quote: quoteText },
            { path: "../escape.md", quote: "bad" },
            { path: "C:/Windows/win.ini", quote: "bad" },
            { path: "\\\\server\\share\\file.md", quote: "bad" },
            { path: "/etc/passwd", quote: "bad" },
            { path: "%2e%2e/secret.md", quote: "bad" },
          ],
        },
      ],
      conflicts: [],
      unverified: [],
    };

    await using screen = await render(<Harness decision={decision} steps={makeTruncatedSteps()} />);

    const noteEl = screen.container.querySelector('[data-decision-note="true"]');
    expect(noteEl?.textContent).toContain("only jbk's answer in the app counts");

    // 1 safe chip button, 5 inert unsafe spans
    const safeButtons = screen.container.querySelectorAll("button[data-decision-source]");
    const inertSpans = screen.container.querySelectorAll("span[data-decision-source-inert]");
    expect(safeButtons.length).toBe(1);
    expect(inertSpans.length).toBe(5);

    // Click valid source chip -> opens viewer with <mark> highlight -> Escape closes
    await userEvent.click(safeButtons[0]!);
    const mark = screen.container.querySelector('mark[data-source-quote="true"]');
    expect(mark?.textContent).toBe(quoteText);
    await userEvent.keyboard("{Escape}");
    expect(screen.container.querySelector('[role="dialog"]')).toBeNull();

    // Run trace is collapsed by default and shows "Too long to show here" when opened
    const trace = screen.container.querySelector(
      'details[data-decision-section="trace"]',
    ) as HTMLDetailsElement;
    expect(trace.open).toBe(false);
    await userEvent.click(trace.querySelector("summary")!);
    expect(trace.open).toBe(true);
    expect(trace.textContent).toContain("Too long to show here");
    expect(trace.textContent).not.toContain("aaaaaaaaaa");
  });

  it("cleans raw Markdown links and bold in quote previews while still highlighting the verbatim quote", async () => {
    const rawQuote =
      "The existing [zoom edit](blur-v2/final/zoom-preview-blur-v2.mp4) is the control. **Not established:** persistence at normal speed.";
    MOCK_FILES.map.set("beats/TRIAL.md", `# Trial\n\n${rawQuote}\nEnd.`);
    const decision: DecisionCardData = {
      version: 1,
      projectRoot: "C:/pilot/project",
      question: "What can change?",
      summary: "Summary.",
      note: null,
      counts: { waiting: 1, approved: 0, open: 0, conflicts: 0, unverified: 0, quotesChecked: 1 },
      items: [
        {
          topic: "Real camera move",
          status: "waiting",
          statement: "Decide on A/B.",
          sources: [{ path: "beats/TRIAL.md", quote: rawQuote }],
        },
      ],
      conflicts: [],
      unverified: [],
    };

    await using screen = await render(<Harness decision={decision} steps={[]} />);
    const cardRoot = screen.container.querySelector('[data-decision-card="true"]')!;
    expect(cardRoot.textContent).toContain("The existing zoom edit is the control.");
    expect(cardRoot.textContent).toContain("Not established: persistence at normal speed.");
    expect(cardRoot.textContent).not.toContain("[zoom edit](");
    expect(cardRoot.textContent).not.toContain("**Not established:**");

    await userEvent.click(cardRoot.querySelector("button[data-decision-source]")!);
    const mark = screen.container.querySelector('mark[data-source-quote="true"]');
    expect(mark?.textContent).toBe(rawQuote);
    await userEvent.keyboard("{Escape}");
  });

  it("passes 120-step seeded UI interaction property test on real 30 KB f2e1 fixture (Item 6)", async () => {
    const decision = parseDecisionCardData({ data: { decision: f2e1Fixture.decision } })!;
    for (const item of decision.items) {
      for (const src of item.sources) {
        MOCK_FILES.map.set(src.path, `Header\n${src.quote}\nFooter`);
      }
    }
    const errors: string[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener("error", onError);

    try {
      await using screen = await render(
        <Harness decision={decision} steps={makeTruncatedSteps()} />,
      );
      const rng = mulberry32(20261211);
      const root = screen.container;

      for (let step = 0; step < 120; step++) {
        const dialog = root.querySelector('[role="dialog"]');
        if (dialog !== null) {
          if (rng() < 0.5) {
            await userEvent.keyboard("{Escape}");
          } else {
            const backBtn = dialog.querySelector("button");
            if (backBtn) await userEvent.click(backBtn);
          }
          expect(root.querySelector('[role="dialog"]')).toBeNull();
        } else {
          const action = rng();
          if (action < 0.6) {
            const summaries = [...root.querySelectorAll("details > summary")];
            const pick = summaries[Math.floor(rng() * summaries.length)];
            if (pick) await userEvent.click(pick);
          } else {
            const chips = [...root.querySelectorAll("button[data-decision-source]")].filter(
              (el) => el.closest("details:not([open])") === null,
            );
            const pick = chips[Math.floor(rng() * chips.length)];
            if (pick) {
              await userEvent.click(pick);
              expect(root.querySelector('[role="dialog"]')).not.toBeNull();
            }
          }
        }
        expect(root.querySelector('[data-decision-section="waiting"]')).not.toBeNull();
        expect(root.querySelectorAll('[data-decision-card="true"] a').length).toBe(0);
      }
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  });

  it("meets 30 KB f2e1 render & toggle perf budgets vs ChatMarkdown baseline and passes 200-cycle soak (Item 8)", async () => {
    const decision = parseDecisionCardData({ data: { decision: f2e1Fixture.decision } })!;
    const firstSource = decision.items.find((i) => i.status === "waiting")!.sources[0]!;
    MOCK_FILES.map.set(firstSource.path, `Before\n${firstSource.quote}\nAfter`);

    // Warmup
    for (let w = 0; w < 3; w++) {
      await using _ = await render(<Harness decision={decision} steps={makeTruncatedSteps()} />);
    }

    const mountTimes: number[] = [];
    const toggleTimes: number[] = [];
    for (let i = 0; i < 20; i++) {
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 explicit render benchmark
      const t0 = performance.now();
      await using screen = await render(
        <Harness decision={decision} steps={makeTruncatedSteps()} />,
      );
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 explicit render benchmark
      mountTimes.push(performance.now() - t0);

      const summary = screen.container.querySelector(
        'details[data-decision-section="approved"] > summary',
      ) as HTMLElement;
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 explicit toggle benchmark
      const t1 = performance.now();
      summary.click();
      // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- Item 8 measures post-paint toggle latency
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 explicit toggle benchmark
      toggleTimes.push(performance.now() - t1);
    }

    // Markdown baseline on the same 30 KB f2e1 body
    const mdMountTimes: number[] = [];
    for (let i = 0; i < 10; i++) {
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 ChatMarkdown baseline benchmark
      const t0 = performance.now();
      await using _ = await render(<ChatMarkdown text={f2e1Fixture.body} cwd={undefined} />);
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Item 8 ChatMarkdown baseline benchmark
      mdMountTimes.push(performance.now() - t0);
    }

    const mountP50 = percentile(mountTimes, 50);
    const mountP95 = percentile(mountTimes, 95);
    const toggleP50 = percentile(toggleTimes, 50);
    const toggleP95 = percentile(toggleTimes, 95);
    const mdP50 = percentile(mdMountTimes, 50);
    const mdP95 = percentile(mdMountTimes, 95);
    console.log(
      `[BENCH f2e1] DecisionCard mount p50=${mountP50.toFixed(1)}ms p95=${mountP95.toFixed(1)}ms | toggle p50=${toggleP50.toFixed(1)}ms p95=${toggleP95.toFixed(1)}ms | ChatMarkdown mount p50=${mdP50.toFixed(1)}ms p95=${mdP95.toFixed(1)}ms`,
    );

    expect(mountP95).toBeLessThanOrEqual(150);
    expect(toggleP95).toBeLessThanOrEqual(50);

    // 200-cycle UI soak (Item 8a)
    await using soakScreen = await render(
      <Harness decision={decision} steps={makeTruncatedSteps()} />,
    );
    const baselineNodes = soakScreen.container.querySelectorAll("*").length;
    const chip = soakScreen.container.querySelector("button[data-decision-source]") as HTMLElement;
    const approvedSummary = soakScreen.container.querySelector(
      'details[data-decision-section="approved"] > summary',
    ) as HTMLElement;
    for (let c = 0; c < 200; c++) {
      chip.click();
      await Promise.resolve();
      const dlg = soakScreen.container.querySelector('[role="dialog"]');
      if (dlg) {
        dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      approvedSummary.click();
    }
    await Promise.resolve();
    expect(soakScreen.container.querySelectorAll('[role="dialog"]').length).toBe(0);
    const postNodes = soakScreen.container.querySelectorAll("*").length;
    expect(postNodes).toBeLessThanOrEqual(Math.ceil(baselineNodes * 1.05));
  });

  it("renders empty-waiting fallback, unverified entries, empty quotes/sources, and failed trace steps cleanly", async () => {
    const minimalDecision: DecisionCardData = {
      version: 1,
      projectRoot: "C:/pilot/project",
      question: "Anything pending?",
      summary: "",
      note: null,
      counts: {
        waiting: 0,
        approved: 0,
        open: 0,
        conflicts: 0,
        unverified: 0,
        quotesChecked: 0,
      },
      items: [],
      conflicts: [],
      unverified: [],
    };
    await using emptyScreen = await render(<Harness decision={minimalDecision} steps={[]} />);
    await expect.element(emptyScreen.getByText("No items currently waiting on you.")).toBeVisible();
    expect(emptyScreen.container.querySelector('[data-decision-section="approved"]')).toBeNull();
    expect(emptyScreen.container.querySelector('[data-decision-section="trace"]')).toBeNull();

    const edgeDecision: DecisionCardData = {
      version: 1,
      projectRoot: "C:/pilot/project",
      question: "Edge cases?",
      summary: "Short summary.",
      note: "An earlier answer from a CLI thread was not accepted.",
      counts: {
        waiting: 1,
        approved: 0,
        open: 0,
        conflicts: 1,
        unverified: 1,
        quotesChecked: 1,
      },
      items: [
        {
          topic: "Empty sources item",
          status: "waiting",
          statement: "Statement without sources.",
          sources: [],
        },
      ],
      conflicts: [
        {
          claim: "Claim without source label",
          claimSource: "",
          truth: "Verified truth.",
          sources: [{ path: "notes/a.md", quote: "" }],
        },
      ],
      unverified: ["Unchecked topic: file missing"],
    };
    const failedSteps: ReadonlyArray<WorkflowStep> = [
      {
        name: "verify",
        kind: "step",
        status: "failed",
        attempts: 1,
        detail: "boom",
        threadId: null,
        environmentId: null,
        startedAt: "2026-12-11T03:26:14.000Z",
        endedAt: "2026-12-11T03:26:15.000Z",
        result: null,
        said: null,
      },
    ];
    await using edgeScreen = await render(<Harness decision={edgeDecision} steps={failedSteps} />);
    await expect
      .element(edgeScreen.getByText("An earlier answer from a CLI thread was not accepted."))
      .toBeVisible();
    const unverifiedSummary = edgeScreen.container.querySelector(
      'details[data-decision-section="unverified"] > summary',
    ) as HTMLElement;
    expect(unverifiedSummary).not.toBeNull();
    unverifiedSummary.click();
    await expect.element(edgeScreen.getByText("Unchecked topic: file missing")).toBeVisible();
    const traceSummary = edgeScreen.container.querySelector(
      'details[data-decision-section="trace"] > summary',
    ) as HTMLElement;
    traceSummary.click();
    await expect.element(edgeScreen.getByText("verify")).toBeVisible();
  });
});
