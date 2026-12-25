import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import { parseBotProfile, toggleBotProfilePausedJson } from "../team/team.logic";
import {
  detectThreadHumanGates,
  formatDirectModeRoomNote,
  resolveActiveCheckout,
  resolveSpecialistCheckout,
} from "./jeonguSpecialistView.logic";

const TID = ThreadId.make("thread-bot-1");
const question = (runId: string, overrides: Partial<WorkflowQuestion> = {}): WorkflowQuestion => ({
  runId,
  name: "review",
  askedAt: "2026-12-20T12:00:00.000Z",
  request: { title: "Approve draft", humanOnly: true },
  thread: { threadId: TID, environmentId: null },
  ...overrides,
});
const gate = (overrides: Partial<Parameters<typeof detectThreadHumanGates>[0]>) =>
  detectThreadHumanGates({
    environmentId: EnvironmentId.make("env-local"),
    threadId: TID,
    threadStatus: "live",
    projection: { runtimeRequests: [], turnItems: [] },
    shellHasPendingApprovals: false,
    liveLoaded: true,
    liveRunIds: new Set(),
    liveQuestions: [],
    hasUnlistedQuestions: false,
    botQuestionsLoaded: true,
    botQuestionsError: false,
    botQuestions: [],
    ...overrides,
  });

describe("jeonguSpecialistView.logic", () => {
  it("never picks a computer silently and never swaps a disconnected one for another", () => {
    const pc = { environmentId: EnvironmentId.make("env-pc"), workspaceRoot: "C:\\work\\site" };
    const laptop = { environmentId: EnvironmentId.make("env-laptop"), workspaceRoot: "/work/site" };
    const both = [pc, laptop];
    const cases = [
      [[pc], undefined, undefined, "resolved", pc, false],
      [both, undefined, undefined, "choose", null, true],
      [both, "env-laptop", undefined, "choose", null, true],
      [both, "env-laptop", "/work/site/", "resolved", laptop, true],
      [both, "env-pc", "c:/work/site", "resolved", pc, true],
      [both, "env-gone", "/work/site", "disconnected", null, true],
      [[pc], "env-laptop", "/work/site", "disconnected", null, true],
      [[pc], "env-laptop", undefined, "disconnected", null, true],
      [[], undefined, undefined, "disconnected", null, false],
    ] as const;
    for (const [members, env, root, status, member, showPicker] of cases)
      expect(resolveSpecialistCheckout(members, env, root)).toEqual({ status, member, showPicker });
  });

  it("keeps Bot links on the open page's or code thread's computer, and on none until one is chosen", () => {
    const pc = { id: "p1", environmentId: "env-pc", workspaceRoot: "/pc/site" };
    const laptop = { id: "p1", environmentId: "env-laptop", workspaceRoot: "/laptop/site" };
    const both = [pc, laptop];
    const onLaptop = { env: "env-laptop", root: "/laptop/site" };
    const gone = { env: "env-gone", root: "/gone/site" };
    const thread = { environmentId: "env-laptop", projectId: "p1" };
    const cases = [
      [both, onLaptop, null, "resolved", laptop, onLaptop],
      [both, undefined, thread, "resolved", laptop, onLaptop],
      [both, {}, null, "choose", null, {}],
      [both, { env: "env-laptop" }, null, "choose", null, {}],
      [[pc], {}, null, "resolved", pc, { env: "env-pc", root: "/pc/site" }],
      [both, gone, null, "disconnected", null, gone],
      [[pc], undefined, thread, "disconnected", null, { env: "env-laptop" }],
      [[pc, { ...laptop, archivedAt: "x" }], undefined, thread, "disconnected", null, onLaptop],
    ] as const;
    for (const [projects, page, at, status, member, search] of cases)
      expect(resolveActiveCheckout(projects, page, at)).toEqual({ status, member, search });
  });

  it("fails closed when thread or workflow gate state is unavailable or unlisted questions are incomplete", () => {
    const unbound = gate({ threadId: null, threadStatus: "empty", projection: null });
    expect(unbound.state).toBe("no_thread");
    for (const patch of [
      { threadStatus: "synchronizing" as const },
      { botQuestionsLoaded: false },
      { botQuestionsError: true },
      { hasUnlistedQuestions: true, botQuestionsLoaded: false },
      { hasUnlistedQuestions: true, botQuestionsError: true },
      { hasUnlistedQuestions: true, botQuestionsHasMore: true },
    ]) {
      expect(gate(patch).state).toBe("loading");
    }
  });

  it("blocks direct mode on pending approvals, user inputs, proposal cards, and matching humanOnly waits only", () => {
    expect(gate({ botQuestions: [question("ahead-of-live-feed")] }).state).toBe("blocked");
    const req = { id: "req-u1", createdAt: 0, responseCapability: { type: "live" } };
    const reqU1 = { ...req, kind: "user_input", status: "pending" } as never;
    const runId = RunId.make("proposal");
    const card = (decision: string) =>
      ({ id: decision, runId, type: "system_notice", proposalCard: { decision } }) as never;
    const blocked = gate({
      projection: { runtimeRequests: [reqU1], turnItems: [card("pending")] },
      shellHasPendingApprovals: true,
      liveRunIds: new Set(["r-human", "r-other-env", "r-non-human"]),
      liveQuestions: [
        question("r-human"),
        question("r-other-env", { thread: { threadId: TID, environmentId: "env-remote" } }),
        question("r-non-human", { request: { title: "Optional note" } }),
      ],
      hasUnlistedQuestions: true,
      botQuestions: [question("r-unlisted", { request: { data: { review: {} } } })],
    });
    expect(blocked.state).toBe("blocked");
    expect(new Set(blocked.blockers.map((b) => b.kind))).toEqual(
      new Set(["approval", "user_input", "proposal_card", "human_only_wait"]),
    );
    const waits = blocked.blockers.filter((b) => b.kind === "human_only_wait");
    expect(waits.map((b) => b.runId).toSorted()).toEqual(["r-human", "r-unlisted"]);

    const projection = { runtimeRequests: [], turnItems: [card("pending")] };
    const forRun = (status: "running" | "rolled_back") =>
      gate({ projection: { ...projection, runs: [{ id: runId, status }] } });
    expect(gate({ projection }).state).toBe("blocked");
    expect(forRun("running").state).toBe("blocked");
    expect(forRun("rolled_back").state).toBe("clear");
    const clear = gate({
      projection: { runtimeRequests: [], turnItems: [card("approved")] },
      hasUnlistedQuestions: true,
      liveRunIds: new Set(["r-closed"]),
      liveQuestions: [
        question("other", { thread: { threadId: "thread-other", environmentId: null } }),
        question("r-non-human", { request: { title: "FYI" } }),
      ],
      botQuestions: [question("r-closed")],
    });
    expect(clear).toEqual({ state: "clear", blockers: [], detail: null });
  });

  it("round-trips paused flag in profile.json while preserving unknown fields and bounds room notes", () => {
    const raw =
      '{"id":"maker","name":"Maker","job":"Drafts","primary":false,"order":1,"picture":"m.svg","model":{"instanceId":"claudeAgent","model":"claude-sonnet-5-5","options":[]},"may":["write"],"mayNot":["publish"],"customMeta":"keep-me"}';
    const pausedJson = toggleBotProfilePausedJson(raw, true)!;
    expect(JSON.parse(pausedJson).customMeta).toBe("keep-me");
    const file = "team/maker/profile.json";
    const p1 = parseBotProfile(pausedJson, file);
    expect("error" in p1 ? null : p1.paused).toBe(true);
    const p2 = parseBotProfile(toggleBotProfilePausedJson(pausedJson, false)!, file);
    expect("error" in p2 ? null : Boolean(p2.paused)).toBe(false);
    expect(toggleBotProfilePausedJson("{bad", true)).toBeNull();
    const longNote = formatDirectModeRoomNote("maker", "a\n\nb ".repeat(600), "direct_message");
    expect(longNote.length).toBeLessThanOrEqual(1_200);
    expect(longNote).not.toContain("\n");
  });
});
