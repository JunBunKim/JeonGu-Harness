import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  countThreadAttention,
  partitionRailProjects,
  reorderRailProjects,
  resolveNamedProject,
  sumAttention,
  threadAttention,
  validateThreadScopeSearch,
} from "./jeonguScopeRail.logic";

const ENV_A = "env-a" as EnvironmentId;
const LONG_PROJECT_KEY = `path:env-a:c:\\users\\owner\\documents\\${"nested-workspace\\".repeat(12)}project`;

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
    // Known or not, so a project that is gone never widens the sidebar to every thread.
    expect(resolveNamedProject("/env-a/t1", { scope: "unknown" })).toBe("unknown");
    expect(resolveNamedProject("/settings/general", { scope: "p1" })).toBe("p1");
    expect(resolveNamedProject("/env-a/t1", {})).toBeUndefined();
    // The issues page's own `scope` is a tracker's.
    expect(resolveNamedProject("/issues", { scope: "ENG" })).toBeUndefined();
  });

  it("keeps the bar's order, and what a first drag saves, independent of the sidebar's order", () => {
    const project = (projectKey: string, displayName: string) => ({
      projectKey,
      displayName,
      pinned: false,
    });
    const listed = [
      project("k3", "zeta"),
      project("k2", "Alpha"),
      project("k4", "Mid"),
      project("k1", "alpha"),
    ];
    for (const input of [listed, listed.toReversed()]) {
      const keys = (order: ReadonlyArray<string>) =>
        partitionRailProjects(input, [], order).unpinned.map((p) => p.projectKey);
      expect(keys([])).toEqual(["k1", "k2", "k4", "k3"]);
      expect(keys(["k3"])).toEqual(["k3", "k1", "k2", "k4"]);
      expect(reorderRailProjects(input, [], "k3", "k2")).toEqual(["k1", "k3", "k2", "k4"]);
    }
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
});
