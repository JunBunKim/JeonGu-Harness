import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import {
  partitionRailProjects,
  reorderRailProjects,
  resolveActiveScope,
  resolveBotsAvailability,
  resolveMenuCheckout,
  resolveShellScope,
  summarizeScopeRail,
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
  it("preserves valid long project keys and strips invalid ?scope with explicit undefined", () => {
    expect(LONG_PROJECT_KEY.length).toBeGreaterThan(200);
    expect(validateThreadScopeSearch({ scope: ` ${LONG_PROJECT_KEY} ` })).toStrictEqual({
      scope: LONG_PROJECT_KEY,
    });
    for (const raw of [{}, { scope: " " }, { scope: 123 }, { scope: "a\u0000b" }]) {
      expect(validateThreadScopeSearch(raw)).toStrictEqual({ scope: undefined });
    }
    const cases: ReadonlyArray<readonly [string, string | undefined, unknown]> = [
      ["/bots", undefined, { kind: "all" }],
      ["/bots/setup/", undefined, { kind: "setup" }],
      [
        `/bots/${encodeURIComponent(LONG_PROJECT_KEY)}`,
        undefined,
        { kind: "project", projectKey: LONG_PROJECT_KEY },
      ],
      ["/settings/general", undefined, { kind: "settings" }],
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
    const cases = [
      [[{ connected: true, botsEnabled: true }], false, "project"],
      [[{ connected: false, botsEnabled: true }], false, "project"],
      [[off, { connected: false, botsEnabled: true }], false, "project"],
      [[off, { connected: false, botsEnabled: undefined }], false, "project"],
      [[], true, "project"],
      [[off, { connected: false, botsEnabled: false }], false, "code"],
      [[], false, "code"],
    ] as const;
    for (const [computers, starting, kind] of cases) {
      const bots = resolveBotsAvailability(computers, starting);
      expect(resolveShellScope(bots, "/env-a/t1", "p1").kind).toBe(kind);
      expect(resolveShellScope(bots, "/bots/p1").kind).toBe(kind);
    }
    expect(resolveShellScope("away", "/env-a/t1")).toEqual({ kind: "code" });
    expect(resolveShellScope("away", "/settings/general")).toEqual({ kind: "code" });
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
