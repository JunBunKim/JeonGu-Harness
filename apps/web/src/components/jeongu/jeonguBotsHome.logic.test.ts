import type { EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Home from "./jeonguBotsHome.logic";

const [A, B] = ["env-a" as EnvironmentId, "env-b" as EnvironmentId];
const w = (byProject: NonNullable<WorkflowCounts["byProject"]>): WorkflowCounts => ({
  needsYou: 0,
  active: 0,
  total: 0,
  byProject,
});
const g = (
  projectKey: string,
  displayName: string,
  roots: [EnvironmentId, string][],
  archived = false,
) => ({
  projectKey,
  displayName,
  archived,
  memberProjects: roots.map(([environmentId, workspaceRoot]) => ({ environmentId, workspaceRoot })),
});
const GROUPS = [
  g("ig", "Instagram", [
    [A, "c:\\work\\ig\\"],
    [B, "/work/ig"],
  ]),
  g("shorts", "3D Shorts", [[A, "C:/Work/Shorts"]]),
  g("arch", "Archived", [[A, "C:/Work/Old"]], true),
];

describe("jeonguBotsHome.logic", () => {
  it("merges multi-env board rows, gates All Board at >= 2 logical projects, and excludes archived projects", () => {
    const one = Home.buildAllBoardRows(
      GROUPS,
      new Map([
        [A, w({ "C:/Work/IG": { needsYou: 2, active: 1, total: 3 } })],
        [B, w({ "/work/ig": { needsYou: 1, active: 0, total: 1 } })],
      ]),
    );
    expect(Home.shouldShowAllBoard(one)).toBe(false);
    expect(one).toMatchObject([{ projectKey: "ig", needsYou: 3 }]);
    const two = Home.buildAllBoardRows(
      GROUPS,
      new Map([
        [
          A,
          w({
            "C:/Work/IG": { needsYou: 1, active: 2, total: 3 },
            "C:/Work/Shorts": { needsYou: 3, active: 0, total: 3 },
          }),
        ],
      ]),
    );
    expect(Home.shouldShowAllBoard(two)).toBe(true);
    expect(new Set(Home.listSelectableProjects(GROUPS, []).map((p) => p.projectKey))).toEqual(
      new Set(["ig", "shorts"]),
    );
  });
});
