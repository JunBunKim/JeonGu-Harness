import type { EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  parseScopeSearchParam,
  projectTileMonogram,
  resolveActiveScope,
  summarizeScopeRail,
  validateThreadScopeSearch,
} from "./jeonguScopeRail.logic";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const VALID = new Set(["repo:acme/app"]);
const wc = (n: number, a: number, byProject: WorkflowCounts["byProject"]): WorkflowCounts => ({
  needsYou: n,
  active: a,
  total: a,
  byProject,
});

describe("jeonguScopeRail.logic", () => {
  it("validates ?scope search params and resolves route/fallback scope", () => {
    expect(validateThreadScopeSearch({ scope: " repo:acme/app " })).toEqual({
      scope: "repo:acme/app",
    });
    for (const raw of [{}, { scope: " " }, { scope: 123 }, { scope: "a\u0000b" }])
      expect(validateThreadScopeSearch(raw)).toEqual({});
    expect(parseScopeSearchParam("x".repeat(201))).toBeUndefined();
    const cases: ReadonlyArray<readonly [string, string | undefined, unknown]> = [
      ["/bots", undefined, { kind: "all" }],
      ["/bots/setup/", undefined, { kind: "setup" }],
      ["/bots/repo%3Aacme%2Fapp", undefined, { kind: "project", projectKey: "repo:acme/app" }],
      ["/settings/general", undefined, { kind: "settings" }],
      ["/env-a/t1", "repo:acme/app", { kind: "project", projectKey: "repo:acme/app" }],
      ["/env-a/t1", "unknown", { kind: "code" }],
      ["/env-a/t1", undefined, { kind: "code" }],
      ["/bots/%E0%A4%A", undefined, { kind: "code" }],
    ];
    for (const [path, scope, expected] of cases)
      expect(resolveActiveScope(path, VALID, scope)).toEqual(expected);
  });

  it("summarizes SQLite WorkflowCounts.byProject attention and filters tiles", () => {
    const countsByEnv = new Map<EnvironmentId, WorkflowCounts>([
      [ENV_A, wc(3, 5, { "c:\\work\\ig": { needsYou: 2, active: 3, total: 5 } })],
      [ENV_B, wc(1, 2, { "/srv/ig": { needsYou: 1, active: 1, total: 2 } })],
    ]);
    const members = [
      { environmentId: ENV_A, workspaceRoot: "C:/Work/IG/" },
      { environmentId: ENV_A, workspaceRoot: "c:\\work\\ig" },
      { environmentId: ENV_B, workspaceRoot: "/srv/ig/" },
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
      allAttention: { needsYou: 4, active: 7 },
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
    expect(["3D Shorts", "JeonGu", " "].map(projectTileMonogram)).toEqual(["3S", "JE", "?"]);
  });
});
