import type { BotQuickDmPin, EnvironmentId, WorkflowCounts } from "@t3tools/contracts";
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
const m = (environmentId: EnvironmentId, workspaceRoot: string) => ({
  environmentId,
  workspaceRoot,
});
const g = (
  projectKey: string,
  displayName: string,
  memberProjects: ReturnType<typeof m>[],
  archived = false,
) => ({ projectKey, displayName, archived, memberProjects });
const GROUPS = [
  g("ig", "Instagram", [m(A, "c:\\work\\ig\\"), m(B, "/work/ig")]),
  g("shorts", "3D Shorts", [m(A, "C:/Work/Shorts")]),
  g("arch", "Archived", [m(A, "C:/Work/Old")], true),
];

describe("jeonguBotsHome.logic", () => {
  it("merges multi-env board rows, gates >= 2 projects, lists active projects, and toggles pins", () => {
    const one = Home.buildAllBoardRows(
      GROUPS,
      new Map([
        [A, w({ "C:/Work/IG": c(2, 1, 3) })],
        [B, w({ "/work/ig": c(1, 0, 1) })],
      ]),
    );
    expect(one.map((r) => [r.projectKey, r.needsYou])).toEqual([["ig", 3]]);
    const two = Home.buildAllBoardRows(
      GROUPS,
      new Map([[A, w({ "C:/Work/IG": c(1, 2, 3), "C:/Work/Shorts": c(3, 0, 3) })]]),
    );
    expect(two.map((r) => [r.projectKey, r.needsYou])).toEqual([
      ["shorts", 3],
      ["ig", 1],
    ]);
    expect(Home.listSelectableProjects(GROUPS, []).map((p) => p.projectKey)).toEqual([
      "shorts",
      "ig",
    ]);
    const pin: BotQuickDmPin = { environmentId: A, workspaceRoot: "C:\\Work\\IG\\", botId: "lead" };
    const added = Home.toggleBotQuickDmPin([], pin);
    expect(added).toEqual([pin]);
    expect(Home.resolveQuickDmPinTarget(pin, GROUPS)).toEqual({
      projectKey: "ig",
      projectName: "Instagram",
    });
    expect(Home.toggleBotQuickDmPin(added, { ...pin, workspaceRoot: "c:/work/ig" })).toEqual([]);
  });
});
