import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkflowCounts,
  WorkflowQuestion,
  WorkflowRun,
} from "@t3tools/contracts";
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

  it("scopes runs strictly and selects project code threads across duplicate and handoff refs", () => {
    const mkRun = (runId: string, tags: string[]) => ({ runId, tags }) as unknown as WorkflowRun;
    const mkQ = (runId: string) => ({ runId }) as unknown as WorkflowQuestion;
    const scoped = Home.scopeWorkflowsToWorkspace(
      [
        mkRun("mine", ["project:C:/Work/IG/"]),
        mkRun("untagged", []),
        mkRun("other", ["project:C:/Work/Shorts"]),
      ],
      [mkQ("mine"), mkQ("untagged"), mkQ("other")],
      "c:\\work\\ig",
    );
    expect(scoped.runs.map((r) => r.runId)).toEqual(["mine"]);
    expect(scoped.questions.map((q) => q.runId)).toEqual(["mine"]);

    const th = (id: string, environmentId: EnvironmentId, projectId: string, extra = {}) => ({
      id: id as ThreadId,
      environmentId,
      projectId: projectId as ProjectId,
      archivedAt: null,
      handoff: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id as ThreadId },
      ...extra,
    });
    const threads = [
      th("t1", A, "p1"),
      th("t2", B, "p2"),
      th("t3", A, "p1", { handoff: { state: "departed", environmentId: B, threadId: "t4" } }),
      th("t4", B, "p2"),
      th("t5", A, "other"),
      th("t6", A, "p1", { handoff: { state: "departed", environmentId: A, threadId: "t5" } }),
    ];
    const vis = Home.selectProjectCodeThreads(
      threads,
      [
        { environmentId: A, projectId: "p1" as ProjectId },
        { environmentId: B, projectId: "p2" as ProjectId },
      ],
      new Set(),
    );
    expect(vis.map((t) => t.id)).toEqual(["t1", "t2", "t4", "t6"]);
  });
});
