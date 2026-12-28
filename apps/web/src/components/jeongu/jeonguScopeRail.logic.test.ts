import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import {
  botRulesApply,
  botsShown,
  countThreadAttention,
  partitionRailProjects,
  reorderRailProjects,
  resolveActiveScope,
  resolveBotsAvailability,
  resolveMenuCheckout,
  resolveShellScope,
  sumAttention,
  summarizeScopeRail,
  threadAttention,
  validateThreadScopeSearch,
} from "./jeonguScopeRail.logic";
import { resolveActiveCheckout } from "./jeonguSpecialistView.logic";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const LONG_PROJECT_KEY = `path:env-a:c:\\users\\owner\\documents\\${"nested-workspace\\".repeat(12)}project`;
const wc = (n: number, a: number, byProject?: WorkflowCounts["byProject"]): WorkflowCounts => ({
  needsYou: n,
  active: a,
  total: a,
  ...(byProject === undefined ? {} : { byProject }),
});

describe("jeonguScopeRail.logic", () => {
  it("preserves valid long project keys and strips invalid ?scope, leaving an absent one absent", () => {
    expect(LONG_PROJECT_KEY.length).toBeGreaterThan(200);
    expect(validateThreadScopeSearch({ scope: ` ${LONG_PROJECT_KEY} ` })).toStrictEqual({
      scope: LONG_PROJECT_KEY,
    });
    for (const raw of [{ scope: " " }, { scope: 123 }, { scope: "a\u0000b" }]) {
      expect(validateThreadScopeSearch(raw)).toStrictEqual({ scope: undefined });
    }
    expect(validateThreadScopeSearch({})).toStrictEqual({});
    const cases: ReadonlyArray<readonly [string, string | undefined, unknown]> = [
      ["/bots", undefined, { kind: "all" }],
      ["/bots/setup/", undefined, { kind: "setup" }],
      [
        `/bots/${encodeURIComponent(LONG_PROJECT_KEY)}`,
        undefined,
        { kind: "project", projectKey: LONG_PROJECT_KEY },
      ],
      ["/settings/general", undefined, { kind: "settings" }],
      ["/settings/general", "p1", { kind: "project", projectKey: "p1" }],
      // The issues page's own `scope` is a tracker's.
      ["/issues", "ENG", { kind: "code" }],
      ["/env-a/t1", LONG_PROJECT_KEY, { kind: "project", projectKey: LONG_PROJECT_KEY }],
      ["/env-a/t1", "unknown", { kind: "project", projectKey: "unknown" }],
      ["/env-a/t1", undefined, { kind: "code" }],
      ["/bots/%E0%A4%A", undefined, { kind: "code" }],
    ];
    for (const [path, scope, expected] of cases) {
      expect(resolveActiveScope(path, scope)).toEqual(expected);
    }
  });

  it("keeps the Bot rail order, and what a first drag saves, independent of the Classic order", () => {
    const project = (projectKey: string, displayName: string) => ({
      projectKey,
      displayName,
      pinned: false,
    });
    const classic = [
      project("k3", "zeta"),
      project("k2", "Alpha"),
      project("k4", "Mid"),
      project("k1", "alpha"),
    ];
    for (const input of [classic, classic.toReversed()]) {
      const keys = (order: ReadonlyArray<string>) =>
        partitionRailProjects(input, [], order).unpinned.map((p) => p.projectKey);
      expect(keys([])).toEqual(["k1", "k2", "k4", "k3"]);
      expect(keys(["k3"])).toEqual(["k3", "k1", "k2", "k4"]);
      expect(reorderRailProjects(input, [], "k3", "k2")).toEqual(["k1", "k3", "k2", "k4"]);
    }
  });

  it("keeps an open Bot scope while its computer is away and drops it only once Bots are off", () => {
    const off = { connected: true, botsEnabled: false };
    const silent = { connected: false, botsEnabled: undefined };
    // Without the bar, a thread's address needs a computer known to have Bots on. A page of theirs
    // also waits for one that has not said.
    const cases = [
      [[{ connected: true, botsEnabled: true }], false, "project", "project"],
      [[{ connected: false, botsEnabled: true }], false, "project", "project"],
      [[off, { connected: false, botsEnabled: true }], false, "project", "project"],
      [[off, silent], false, "code", "project"],
      [[], true, "code", "project"],
      [[off, { connected: false, botsEnabled: false }], false, "code", "code"],
      [[], false, "code", "code"],
    ] as const;
    for (const [computers, starting, thread, page] of cases) {
      const shell = { projectBar: false, bots: resolveBotsAvailability(computers, starting) };
      expect(resolveShellScope(shell, "/env-a/t1", "p1").kind).toBe(thread);
      expect(resolveShellScope(shell, "/bots/p1").kind).toBe(page);
    }
    const away = { projectBar: false, bots: "away" } as const;
    expect(resolveShellScope(away, "/env-a/t1")).toEqual({ kind: "code" });
    expect(resolveShellScope(away, "/settings/general")).toEqual({ kind: "code" });
  });

  it("chooses a project from the bar with Bots off, for ordinary threads only", () => {
    const bar = { projectBar: true, bots: "off" } as const;
    const p1 = { kind: "project", projectKey: "p1" };
    expect(resolveShellScope(bar, "/env-a/t1", "p1")).toEqual(p1);
    expect(resolveShellScope(bar, "/settings/general", "p1")).toEqual(p1);
    expect(resolveShellScope(bar, "/env-a/t1")).toEqual({ kind: "code" });
    expect(resolveShellScope(bar, "/settings/general")).toEqual({ kind: "code" });
    expect(resolveShellScope(bar, "/bots/p1")).toEqual({ kind: "code" });
    expect(resolveShellScope(bar, "/bots")).toEqual({ kind: "code" });
    // A computer that never said whether it has Bots on does not bring their rules or buttons.
    const silent = { connected: false, botsEnabled: undefined };
    expect(resolveShellScope({ ...bar, bots: "unknown" }, "/env-a/t1", "p1")).toEqual(p1);
    const cached = { connected: false, botsEnabled: true };
    expect(botRulesApply(resolveBotsAvailability([silent], false))).toBe(false);
    expect(botRulesApply(resolveBotsAvailability([silent, cached], true))).toBe(true);
    expect(
      ["on", "away", "unknown", "off"].map((bots) => botsShown(bots as never, "/a/t")),
    ).toEqual([true, false, false, false]);
    expect(
      ["on", "away", "unknown", "off"].map((bots) => botsShown(bots as never, "/bots")),
    ).toEqual([true, true, true, false]);
  });

  it("marks a project for threads that wait for the user or work, also in side chats, unless put away", () => {
    const thread = (projectId: string, overrides: object = {}) =>
      ({
        environmentId: ENV_A,
        projectId,
        archivedAt: null,
        lineage: { parentThreadId: null, relationshipToParent: null },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        runtime: null,
        connectionPhase: "connected",
        ...overrides,
      }) as unknown as Parameters<typeof threadAttention>[0];
    const working = { runtime: { status: "running" } };
    const asked = { hasPendingUserInput: true, pendingUserInputAt: "2026-12-01T10:00:00.000Z" };
    const child = { parentThreadId: "t0", relationshipToParent: "subagent" };
    const wakeAt = "2026-12-01T12:00:00.000Z";
    // Snoozed after it asked, so the question means "ask me later".
    const putAway = { ...asked, snoozedAt: "2026-12-01T11:00:00.000Z", snoozedUntil: wakeAt };
    const threads = [
      thread("a", { hasPendingApprovals: true, ...working }),
      thread("a", asked),
      thread("a", working),
      thread("a"),
      thread("a", { ...working, archivedAt: "2026-12-01T00:00:00.000Z" }),
      // A subagent's work and requests already count on its parent.
      thread("a", { ...working, lineage: child }),
      thread("b", { ...asked, lineage: { ...child, sideChat: true } }),
      thread("c", putAway),
    ].flatMap((each) => threadAttention(each) ?? []);
    const project = (projectId: string) => [{ environmentId: ENV_A, projectId }];
    const at = (time: string) => countThreadAttention(threads, Date.parse(time));
    const asleep = at("2026-12-01T11:30:00.000Z");
    expect(sumAttention(project("a"), asleep)).toEqual({ needsYou: 2, active: 1 });
    expect(sumAttention(project("b"), asleep)).toEqual({ needsYou: 1, active: 0 });
    expect(sumAttention(project("c"), asleep)).toEqual({ needsYou: 0, active: 0 });
    expect(sumAttention(project("c"), at(wakeAt))).toEqual({ needsYou: 1, active: 0 });
  });

  it("never offers another computer for an open project whose checkout is unresolved", () => {
    const pc = { id: "p1", environmentId: "env-pc", workspaceRoot: "/pc/site" };
    const laptop = { id: "p1", environmentId: "env-laptop", workspaceRoot: "/laptop/site" };
    const gone = { env: "env-gone", root: "/gone/site" };
    const online = ["env-pc", "env-laptop"];
    const openPage = (members: ReadonlyArray<typeof pc>, page: typeof gone | {}) =>
      resolveActiveCheckout(members, { members, refs: [] }, page, null, online);
    expect(resolveMenuCheckout(openPage([pc], gone), pc)).toBeNull();
    expect(resolveMenuCheckout(openPage([pc, laptop], {}), pc)).toBeNull();
    expect(resolveMenuCheckout(undefined, pc)).toBe(pc);
  });

  it("derives All and project pips strictly from WorkflowCounts.byProject without untagged inflation", () => {
    const untaggedOnly = new Map<EnvironmentId, WorkflowCounts>([[ENV_A, wc(4, 6)]]);
    expect(summarizeScopeRail([], untaggedOnly).allAttention).toEqual({ needsYou: 0, active: 0 });

    const countsByEnv = new Map<EnvironmentId, WorkflowCounts>([
      [ENV_A, wc(9, 12, { "c:\\work\\ig": { needsYou: 2, active: 3, total: 5 } })],
      [
        ENV_B,
        wc(5, 8, {
          "/srv/ig": { needsYou: 1, active: 1, total: 2 },
          "/srv/ig-archived": { needsYou: 6, active: 6, total: 12 },
        }),
      ],
    ]);
    const members = [
      { environmentId: ENV_A, workspaceRoot: "C:/Work/IG/" },
      { environmentId: ENV_A, workspaceRoot: "c:\\work\\ig" },
      { environmentId: ENV_B, workspaceRoot: "/srv/ig/" },
      {
        environmentId: ENV_B,
        workspaceRoot: "/srv/ig-archived",
        archivedAt: "2026-12-19T00:00:00Z",
      },
    ];
    const summary = summarizeScopeRail(
      [
        {
          projectKey: "p1",
          displayName: "Instagram Automation",
          archived: false,
          memberProjects: members,
        },
        { projectKey: "p2", displayName: "Old", archived: true, memberProjects: [] },
        {
          projectKey: "p3",
          displayName: "Tmp",
          archived: false,
          isScratch: true,
          memberProjects: [],
        },
      ],
      countsByEnv,
    );
    expect(summary).toEqual({
      allAttention: { needsYou: 3, active: 4 },
      projects: [
        {
          projectKey: "p1",
          displayName: "Instagram Automation",
          monogram: "IA",
          needsYou: 3,
          active: 4,
        },
      ],
    });
  });
});
