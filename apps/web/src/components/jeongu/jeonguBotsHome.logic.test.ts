import type { EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Home from "./jeonguBotsHome.logic";

const [A, B] = ["env-a" as EnvironmentId, "env-b" as EnvironmentId];
const c = (needsYou: number, active: number, total: number) => ({ needsYou, active, total });
const w = (byProject: NonNullable<WorkflowCounts["byProject"]>): WorkflowCounts => ({
  needsYou: 0,
  active: 0,
  total: 0,
  byProject,
});
const g = (
  projectKey: string,
  displayName: string,
  roots: [EnvironmentId, string, string?][],
  archived = false,
  isScratch = false,
) => ({
  projectKey,
  displayName,
  archived,
  isScratch,
  memberProjects: roots.map(([environmentId, workspaceRoot, archivedAt]) => ({
    environmentId,
    workspaceRoot,
    ...(archivedAt ? { archivedAt } : {}),
  })),
});
const GROUPS = [
  g("ig", "Instagram", [
    [A, "c:\\work\\ig\\"],
    [B, "/work/ig"],
  ]),
  g("shorts", "3D Shorts", [
    [A, "C:/Work/Shorts"],
    [B, "/work/shorts-old", "2026-12-19T00:00:00Z"],
  ]),
  g("arch", "Archived", [[A, "C:/Work/Old"]], true),
  g("scratch", "Scratch", [[B, "/tmp/scratch"]], false, true),
];

describe("jeonguBotsHome.logic", () => {
  it("merges multi-env rows, gates All Board at >= 2 live projects, and excludes archived/scratch members", () => {
    const one = Home.buildAllBoardRows(
      GROUPS,
      new Map([
        [A, w({ "C:/Work/IG": c(2, 1, 3), "C:/Work/Old": c(4, 1, 5) })],
        [
          B,
          w({ "/work/ig": c(1, 0, 1), "/work/shorts-old": c(2, 1, 3), "/tmp/scratch": c(1, 1, 2) }),
        ],
      ]),
    );
    expect(Home.shouldShowAllBoard(one)).toBe(false);
    expect(one).toMatchObject([{ projectKey: "ig", needsYou: 3 }]);
    const two = Home.buildAllBoardRows(
      GROUPS,
      new Map([[A, w({ "C:/Work/IG": c(1, 2, 3), "C:/Work/Shorts": c(3, 0, 3) })]]),
    );
    expect(Home.shouldShowAllBoard(two)).toBe(true);
    expect(new Set(Home.listSelectableProjects(GROUPS, []).map((p) => p.projectKey))).toEqual(
      new Set(["ig", "shorts"]),
    );
  });

  it("scopes runs, filters project threads across handoffs, and skips parked threads on next", () => {
    const [T, SN] = ["2026-12-20T00:00:00Z", { snoozedUntil: "2099-01-01T00:00:00Z" }];
    const sc = Home.scopeWorkflowsToWorkspace(
      [
        { runId: "m", tags: ["project:C:/Work/IG/"] },
        { runId: "u", tags: [] },
        { runId: "o", tags: ["project:C:/Work/Shorts"] },
      ] as never,
      [{ runId: "m" }, { runId: "u" }, { runId: "o" }] as never,
      "c:\\work\\ig",
    );
    expect([sc.runs.map((r) => r.runId), sc.questions.map((q) => q.runId)]).toEqual([["m"], ["m"]]);
    const th = (id: string, environmentId: EnvironmentId, projectId: string, extra = {}) => ({
      id,
      environmentId,
      projectId,
      archivedAt: null,
      handoff: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      ...extra,
    });
    const dep = (environmentId: EnvironmentId, threadId: string) => ({
      handoff: { state: "departed", environmentId, threadId },
    });
    const list = [
      th("t1", A, "p1"),
      th("t2", B, "p2"),
      th("t3", A, "p1", dep(B, "t4")),
      th("t4", B, "p2"),
      th("t5", A, "x"),
      th("t6", A, "p1", dep(A, "t5")),
      th("t7", A, "p1", SN),
    ] as never;
    const refs = [
      { environmentId: A, projectId: "p1" },
      { environmentId: B, projectId: "p2" },
    ] as never;
    const { active, snoozed } = Home.selectProjectCodeThreads(list, refs, new Set(), T);
    expect([active.map((t) => t.id), snoozed.map((t) => t.id)]).toEqual([
      ["t1", "t2", "t4", "t6"],
      ["t7"],
    ]);
    const nxt = [
      { environmentId: A, id: "t1" },
      { environmentId: A, id: "t2", settledOverride: "settled" },
      { environmentId: A, id: "t3", ...SN },
      { environmentId: B, id: "t4" },
    ] as never;
    const p1 = Home.planProjectNextThread(nxt, { environmentId: A, threadId: "t1" } as never, T);
    const p2 = Home.planProjectNextThread(nxt, { environmentId: B, threadId: "t4" } as never);
    expect([p1.map((t) => t.id), p2]).toEqual([["t4"], []]);
  });
});
