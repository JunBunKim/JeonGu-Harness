import { labelProjects } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCounts } from "@t3tools/contracts/workflow";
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
  it("keeps questions and project handoffs in their own environment across board filters", () => {
    const run = (runId: string, status: string, ...tags: string[]) => ({ runId, status, tags });
    const first = [run("same", "running"), run("hold", "paused"), run("done", "completed")];
    const second = [run("same", "paused", "room:/work/ig/"), run("ask", "waiting")];
    const sources = [
      { env: A, runs: first, questions: [] },
      { env: B, runs: second, questions: [{ runId: "same" }, { runId: "ask" }] },
    ] as never;
    const all = Home.homeStage(GROUPS, sources, null);
    expect(all.rows.map((r) => [r.env, r.run.runId, r.column])).toEqual([
      [A, "same", "Working"],
      [A, "hold", "Held"],
      [A, "done", "Ended"],
      [B, "same", "Needs You"],
      [B, "ask", "Needs You"],
    ]);
    expect(all.idle.map((p) => p.projectKey)).toEqual(["shorts"]);
    const filtered = Home.homeStage(GROUPS, sources, B);
    expect(filtered.rows.map((r) => r.project?.projectKey)).toEqual(["ig", undefined]);
    expect(filtered.idle).toEqual([]);
    const quiet = [A, B].map((env) => ({ env, runs: [], questions: [] }));
    const links = (...args: [typeof quiet, EnvironmentId | null]) =>
      Object.fromEntries(Home.homeStage(GROUPS, ...args).idle.map((p) => [p.projectKey, p.search]));
    const shorts = { env: A, root: "c:\\work\\shorts" };
    expect(links(quiet, null)).toEqual({ ig: {}, shorts });
    expect(links(quiet.slice(0, 1), null)).toEqual({ ig: {}, shorts });
    expect(links(quiet, B)).toEqual({ ig: { env: B, root: "/work/ig" } });
    expect(Home.shouldShowAllBoard([])).toBe(false);
  });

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
    const th = (id: string, environmentId: EnvironmentId, projectId: string, x = {}) => ({
      id,
      environmentId,
      projectId,
      archivedAt: null,
      handoff: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      ...x,
    });
    const ts = [
      th("t1", A, "p1"),
      th("t2", B, "p2"),
      th("t3", A, "p1", { handoff: { state: "departed", environmentId: B, threadId: "t4" } }),
      th("t4", B, "p2"),
      th("t5", A, "x"),
      th("t6", A, "p1", { handoff: { state: "departed", environmentId: A, threadId: "t5" } }),
      th("t7", A, "p1", SN),
      th("t8", A, "p1", { settledOverride: "settled" }),
    ] as never;
    const refs = [
      { environmentId: A, projectId: "p1" },
      { environmentId: B, projectId: "p2" },
    ] as never;
    const p = Home.selectProjectCodeThreads(ts, refs, new Set(), T);
    expect([p.active, p.snoozed, p.settled].map((xs) => xs.map((t) => t.id))).toEqual([
      ["t1", "t2", "t4", "t6"],
      ["t7"],
      ["t8"],
    ]);
    const nxt = [ts[0], ts[7], ts[6], ts[3]] as never;
    const r = (e: EnvironmentId, threadId: string) => ({ environmentId: e, threadId }) as never;
    expect([
      Home.planProjectNextThread(nxt, r(A, "t1"), T).map((t) => t.id),
      Home.planProjectNextThread(nxt, r(B, "t4")),
    ]).toEqual([["t4"], []]);
  });

  it("toggles Quick DM pins with path normalization and preserves multi-checkout identity", () => {
    const p1 = Home.toggleBotQuickDmPin([], {
      environmentId: A,
      workspaceRoot: "C:\\Work\\IG\\",
      botId: "lead",
    });
    const p2 = Home.toggleBotQuickDmPin(p1, {
      environmentId: B,
      workspaceRoot: "/work/ig",
      botId: "lead",
    });
    expect(
      Home.isBotQuickDmPinned(p2, { environmentId: A, workspaceRoot: "c:/work/ig", botId: "lead" }),
    ).toBe(true);
    const [r1, r2] = [
      Home.resolvePinnedBotTarget(GROUPS, p2[0]!),
      Home.resolvePinnedBotTarget(GROUPS, p2[1]!),
    ];
    expect([r1?.group.projectKey, r1?.search, r2?.search]).toEqual([
      "ig",
      { bot: "lead", env: A, root: "c:\\work\\ig" },
      { bot: "lead", env: B, root: "/work/ig" },
    ]);
    const lbl = (p: (typeof p2)[number], r: typeof r1) =>
      Home.formatQuickDmPinLabel(p, r, (id) => (id === A ? "Laptop" : "Server"));
    expect(lbl(p2[0]!, r1)).not.toEqual(lbl(p2[1]!, r2));
    const dup = [
      g("app", "App", [
        [A, "/w/a/app"],
        [A, "/w/b/app"],
      ]),
    ];
    const [d1, d2] = [
      { environmentId: A, workspaceRoot: "/w/a/app", botId: "lead" },
      { environmentId: A, workspaceRoot: "/w/b/app", botId: "lead" },
    ];
    expect(
      Home.formatQuickDmPinLabel(d1, Home.resolvePinnedBotTarget(dup, d1), () => "Laptop"),
    ).not.toEqual(
      Home.formatQuickDmPinLabel(d2, Home.resolvePinnedBotTarget(dup, d2), () => "Laptop"),
    );
    const twins = [g("t1", "App", [[A, "/w/a/app"]]), g("t2", "App", [[A, "/w/b/app"]])];
    const spoken = [d1, d2].map((pin, index) => {
      const label = labelProjects(twins).get(twins[index]!.projectKey);
      const target = Home.resolvePinnedBotTarget(twins, pin);
      return Home.formatQuickDmPinLabel(pin, target, () => "Laptop", label);
    });
    expect(spoken).toEqual(["App (env-a · a) · lead", "App (env-a · b) · lead"]);
    // One project on two computers that share a name and a path.
    const onPcs = [A, B].map((environmentId) => ({
      environmentId,
      environmentLabel: "PC",
      workspaceRoot: "/w/app",
    }));
    const groups = [{ ...g("app", "App", []), memberProjects: onPcs }];
    const labels = labelProjects(groups);
    const pins = onPcs.map((checkout) => ({ ...checkout, botId: "lead" }));
    const spokenOnPcs = pins.map((pin) => {
      const target = Home.resolvePinnedBotTarget(groups, pin);
      return Home.formatQuickDmPinLabel(pin, target, () => "PC", labels.get("app"));
    });
    expect(spokenOnPcs).toEqual(["App (PC #1) · lead", "App (PC #2) · lead"]);
    const details = (...args: Parameters<typeof Home.describePins>) =>
      Home.describePins(...args).map(({ detail }) => detail);
    expect(details(pins, groups, labels, () => "PC")).toEqual(["PC #1 · /w/app", "PC #2 · /w/app"]);
    expect(details([d1, d2], [], new Map(), () => "Gone")).toEqual([
      "Gone · /w/a/app",
      "Gone · /w/b/app",
    ]);
    expect(
      Home.resolvePinnedBotTarget(GROUPS, {
        environmentId: B,
        workspaceRoot: "/work/shorts-old",
        botId: "lead",
      }),
    ).toBeNull();
    expect(
      Home.toggleBotQuickDmPin(p1, {
        environmentId: A,
        workspaceRoot: "c:/work/ig",
        botId: "lead",
      }),
    ).toEqual([]);
  });
});
