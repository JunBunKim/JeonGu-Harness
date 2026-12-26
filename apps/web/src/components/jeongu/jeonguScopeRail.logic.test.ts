import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveActiveScope,
  summarizeScopeRail,
  validateThreadScopeSearch,
} from "./jeonguScopeRail.logic";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const LONG_PROJECT_KEY = `path:env-a:c:\\users\\owner\\documents\\${"nested-workspace\\".repeat(12)}project`;
const VALID = new Set(["repo:acme/app", LONG_PROJECT_KEY]);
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
      ["/draft/d1", "unknown", { kind: "project", projectKey: "unknown" }],
      ["/env-a/t1", undefined, { kind: "code" }],
      ["/bots/%E0%A4%A", undefined, { kind: "code" }],
    ];
    for (const [path, scope, expected] of cases) {
      expect(resolveActiveScope(path, VALID, scope)).toEqual(expected);
    }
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
