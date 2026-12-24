import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import f2e1Fixture from "./__fixtures__/f2e1DecisionFixture.json";
import { isSafeRelativeSourcePath } from "@t3tools/shared/safeRelativePath";
import {
  buildSafeSourceTarget,
  cleanClaimSourceLabel,
  findQuoteRange,
  formatDecisionCountLine,
  formatTraceStepSummary,
  parseDecisionCardData,
} from "./decisionCard.logic";

const makeStep = (overrides: Partial<WorkflowStep>): WorkflowStep => ({
  name: "verify",
  kind: "step",
  status: "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  startedAt: "2026-12-11T03:26:14.503Z",
  endedAt: "2026-12-11T03:26:15.000Z",
  result: null,
  said: null,
  ...overrides,
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Independent safety oracle: syntactically valid relative path with no traversal, root, drive, UNC, or control chars. */
function independentSafePathOracle(candidate: string): boolean {
  if (candidate.length === 0 || candidate !== candidate.trim()) return false;
  if (/[\u0000-\u001f\u007f]/.test(candidate)) return false;
  if (candidate.startsWith("/") || candidate.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(candidate)) return false;
  if (candidate.startsWith("//") || candidate.startsWith("\\\\")) return false;
  let cur = candidate;
  for (let i = 0; i < 4; i++) {
    try {
      const dec = decodeURIComponent(cur);
      if (dec.startsWith("/") || dec.startsWith("\\") || /^[A-Za-z]:/.test(dec)) return false;
      if (dec.split(/[\\/]+/).includes("..")) return false;
      if (/[\u0000-\u001f\u007f]/.test(dec)) return false;
      if (dec === cur) break;
      cur = dec;
    } catch {
      return false;
    }
  }
  return !candidate.split(/[\\/]+/).includes("..");
}

describe("parseDecisionCardData", () => {
  it("parses the real 30 KB f2e1 payload with exact counts and zero 32-hex IDs", () => {
    const parsed = parseDecisionCardData({ data: { decision: f2e1Fixture.decision } });
    expect(parsed).not.toBeNull();
    expect(parsed!.counts).toEqual({
      waiting: 4,
      approved: 6,
      open: 4,
      conflicts: 7,
      unverified: 0,
      quotesChecked: 69,
    });
    expect(formatDecisionCountLine(parsed!.counts)).toBe(
      "4 wait on you · 6 approved · 4 open · 7 conflicts · 69 quotes checked",
    );
    for (const conflict of parsed!.conflicts) {
      expect(conflict.claimSource).not.toMatch(/[0-9a-f]{32}/i);
    }
  });

  it("returns null on missing or malformed decision payloads", () => {
    expect(parseDecisionCardData(null)).toBeNull();
    expect(parseDecisionCardData(undefined)).toBeNull();
    expect(parseDecisionCardData({})).toBeNull();
    expect(parseDecisionCardData({ data: {} })).toBeNull();
    expect(parseDecisionCardData({ data: { decision: { version: 2 } } })).toBeNull();
    expect(
      parseDecisionCardData({
        data: {
          decision: {
            ...f2e1Fixture.decision,
            projectRoot: "   ",
          },
        },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: {
          decision: {
            ...f2e1Fixture.decision,
            items: [{ topic: "x", status: "bogus", statement: "y", sources: [] }],
          },
        },
      }),
    ).toBeNull();
    expect(parseDecisionCardData(new Date(0))).toBeNull();
    expect(
      parseDecisionCardData({
        data: { decision: { ...f2e1Fixture.decision, note: 123 } },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: {
          decision: {
            ...f2e1Fixture.decision,
            items: [{ topic: "x", status: "open", statement: "y", sources: ["bad"] }],
          },
        },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: {
          decision: {
            ...f2e1Fixture.decision,
            items: [
              { topic: "x", status: "open", statement: "y", sources: [{ path: 1, quote: "q" }] },
            ],
          },
        },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: { decision: { ...f2e1Fixture.decision, conflicts: ["bad"] } },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: {
          decision: {
            ...f2e1Fixture.decision,
            conflicts: [{ claim: 1, claimSource: "s", truth: "t", sources: [] }],
          },
        },
      }),
    ).toBeNull();
    expect(
      parseDecisionCardData({
        data: { decision: { ...f2e1Fixture.decision, unverified: [123] } },
      }),
    ).toBeNull();
  });

  it("formats singular counts and unverified suffix", () => {
    expect(
      formatDecisionCountLine({
        waiting: 1,
        approved: 0,
        open: 0,
        conflicts: 1,
        unverified: 2,
        quotesChecked: 1,
      }),
    ).toBe("1 wait on you · 0 approved · 0 open · 1 conflict · 1 quote checked · 2 not verified");
  });

  it("cleans single and plural 32-hex memory run IDs in claimSource", () => {
    expect(
      cleanClaimSourceLabel("Memory run 910751cccd31e09d878e1e4e036d8c26, citing TRIAL.md"),
    ).toBe("Team memory, citing TRIAL.md");
    expect(
      cleanClaimSourceLabel(
        "Memory runs 910751cccd31e09d878e1e4e036d8c26 and 3e15499a00112233445566778899aabb, citing PICKUP.md",
      ),
    ).toBe("Team memory, citing PICKUP.md");
  });
});

describe("isSafeRelativeSourcePath & buildSafeSourceTarget", () => {
  it("accepts clean project-relative paths and rejects traversal, rooted, drive, UNC, and URL-encoded escapes", () => {
    expect(isSafeRelativeSourcePath("beats/tennis-after-pop/PICKUP.md")).toBe(true);
    expect(buildSafeSourceTarget("C:/pilot/project", "beats/PICKUP.md", "quote")).toEqual({
      path: "C:/pilot/project/beats/PICKUP.md",
      cwd: "C:/pilot/project",
      relativePath: "beats/PICKUP.md",
      quote: "quote",
    });

    const unsafe = [
      "",
      "   ",
      "../secret.txt",
      "a/../../secret.txt",
      "a\\..\\secret.txt",
      "%2e%2e/secret.txt",
      "%252e%252e%252fsecret.txt",
      "/etc/passwd",
      "\\Windows\\win.ini",
      "C:/Windows/win.ini",
      "C:\\Windows\\win.ini",
      "\\\\server\\share\\file.txt",
      "//server/share/file.txt",
      "~",
      "~/secret.txt",
      "~\\secret.txt",
      "%7e/secret.txt",
      "file\u0000.txt",
      "bad%ZZpath.md",
      " leading-space.md",
    ];
    for (const bad of unsafe) {
      expect(isSafeRelativeSourcePath(bad), `should reject ${JSON.stringify(bad)}`).toBe(false);
      expect(buildSafeSourceTarget("C:/pilot/project", bad, "q")).toBeNull();
    }
    expect(isSafeRelativeSourcePath(123)).toBe(false);
    expect(isSafeRelativeSourcePath("a%00b.md")).toBe(false);
    expect(buildSafeSourceTarget("", "beats/PICKUP.md", "q")).toBeNull();
  });
});

describe("formatTraceStepSummary", () => {
  it("renders Too long to show here for 8000+ char truncated step results without parsing", () => {
    const truncated = `{"items":[${"x".repeat(8_050)}…`;
    expect(formatTraceStepSummary(makeStep({ result: truncated }))).toBe("Too long to show here");
  });

  it("prefers step.said and keeps short results readable", () => {
    expect(formatTraceStepSummary(makeStep({ said: "Verified 69 quotes" }))).toBe(
      "Verified 69 quotes",
    );
    expect(formatTraceStepSummary(makeStep({ result: { project: "pilot" } }))).toContain("pilot");
    expect(formatTraceStepSummary(makeStep({ result: null, status: "running" }))).toBe("running");
  });
});

describe("findQuoteRange", () => {
  it("finds exact, collapsed-whitespace, and typographic-quote matches", () => {
    const content = "Line one.\nKeep   the “opening”\nshot—clean.\nLine three.";
    const match = findQuoteRange(content, 'Keep the "opening" shot-clean.');
    expect(match).not.toBeNull();
    expect(content.slice(match!.start, match!.end)).toBe("Keep   the “opening”\nshot—clean.");
    expect(findQuoteRange("exact match here", "exact match")).toEqual({ start: 0, end: 11 });
    expect(findQuoteRange("", "abc")).toBeNull();
    expect(findQuoteRange("abc", "   ")).toBeNull();
    expect(findQuoteRange("abc", "missing")).toBeNull();
    expect(findQuoteRange("  ‘single’  ", "'single'")).toEqual({ start: 2, end: 10 });
  });
});

describe("Seeded fuzz test (1,200 cases, Item 6)", () => {
  it("never throws on 1,200 randomized/adversarial payloads and obeys the independent path oracle", () => {
    const rng = mulberry32(20261211);
    const pool = [
      "beats/PICKUP.md",
      "docs/guide.md",
      "../escape.md",
      "a/../../b.md",
      "%2e%2e/escape.md",
      "%252e%252e/escape.md",
      "/etc/passwd",
      "\\Windows\\win.ini",
      "C:/Windows/win.ini",
      "\\\\unc\\share\\x.md",
      "//unc/share/x.md",
      "dir/file\u0000.md",
      "dir/\u202erev.md",
      "a/b%2f..%2fc.md",
      "normal/nested/file-1.md",
      "",
      "  padded.md  ",
    ];
    const pick = <T>(arr: ReadonlyArray<T>): T => arr[Math.floor(rng() * arr.length)]!;

    let validCount = 0;
    let malformedCount = 0;

    for (let i = 0; i < 1_200; i++) {
      const mode = i % 5;
      let candidate: unknown;
      if (mode === 0) {
        // Malformed root/types/prototype keys
        const badKinds: ReadonlyArray<unknown> = [
          null,
          42,
          "str",
          [],
          { data: "nope" },
          { data: { decision: null } },
          { data: { decision: { version: 1, projectRoot: 123 } } },
          JSON.parse('{"__proto__":{"polluted":true},"data":{"decision":{"version":1}}}'),
          {
            data: {
              decision: {
                version: 1,
                projectRoot: "C:/p",
                question: "q",
                summary: "s",
                items: "bad",
                conflicts: [],
                unverified: [],
              },
            },
          },
        ];
        candidate = pick(badKinds);
      } else if (mode === 1) {
        // Deeply nested junk
        let nested: Record<string, unknown> = { leaf: "x" };
        for (let d = 0; d < 12; d++) nested = { child: nested };
        candidate = { data: { decision: nested } };
      } else {
        // Valid-shaped payload with randomized safe/unsafe paths & hostile strings
        const p1 = pick(pool);
        const p2 = pick(pool);
        const status = rng() < 0.15 ? "invalid-status" : pick(["waiting", "approved", "open"]);
        candidate = {
          data: {
            decision: {
              version: rng() < 0.1 ? 99 : 1,
              projectRoot: rng() < 0.08 ? "" : "C:/pilot/project",
              question: `Q-${i} [click](C:/Windows/win.ini) <img src=x>`,
              summary: "x".repeat(Math.floor(rng() * 600)),
              note: rng() < 0.3 ? `Re-ask note ${i}` : null,
              items: [
                {
                  topic: `Topic ${i} | &lt;`,
                  status,
                  statement: `Statement ${i} https://example.com`,
                  sources: [
                    { path: p1, quote: `Quote ${i}` },
                    { path: p2, quote: `Quote B ${i}` },
                  ],
                },
              ],
              conflicts: [
                {
                  claim: `Claim ${i}`,
                  claimSource: `Memory run ${"a".repeat(32)}`,
                  truth: `Truth ${i}`,
                  sources: [{ path: p1, quote: `CQuote ${i}` }],
                },
              ],
              unverified: rng() < 0.2 ? [`Unverified ${i}`] : [],
            },
          },
        };
      }

      const parsed = parseDecisionCardData(candidate);
      if (parsed === null) {
        malformedCount++;
      } else {
        validCount++;
        const allSources = [
          ...parsed.items.flatMap((it) => it.sources),
          ...parsed.conflicts.flatMap((c) => c.sources),
        ];
        for (const src of allSources) {
          const target = buildSafeSourceTarget(parsed.projectRoot, src.path, src.quote);
          const oracleAllows = independentSafePathOracle(src.path);
          expect(
            target !== null,
            `case ${i} path ${JSON.stringify(src.path)} disagreed with oracle`,
          ).toBe(oracleAllows);
          if (target !== null) {
            expect(target.relativePath).toBe(src.path.replaceAll("\\", "/"));
          }
        }
      }
    }

    expect(validCount).toBeGreaterThan(400);
    expect(malformedCount).toBeGreaterThan(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
