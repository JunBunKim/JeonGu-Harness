import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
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

type Checkout = { id: string; environmentId: string; workspaceRoot: string };
const groupOf = <P extends Checkout>(members: ReadonlyArray<P>, refs = members) => ({
  members,
  refs: refs.map(({ id, environmentId }) => ({ environmentId, projectId: id })),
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
    const otherFolder = { environmentId: "env-pc", projectId: "p2" };
    const unloaded = { environmentId: "env-pc", projectId: null };
    const online = ["env-pc", "env-laptop"];
    const cases = [
      [both, onLaptop, null, "resolved", laptop, onLaptop],
      [both, undefined, thread, "resolved", laptop, onLaptop],
      [both, {}, null, "choose", null, {}],
      [both, { env: "env-laptop" }, null, "choose", null, {}],
      [[pc], {}, null, "resolved", pc, { env: "env-pc", root: "/pc/site" }],
      [both, gone, null, "disconnected", null, gone],
      [[pc], undefined, unloaded, "disconnected", null, { env: "env-pc" }],
      [[pc], undefined, thread, "disconnected", null, { env: "env-laptop" }],
      [[pc, { ...laptop, archivedAt: "x" }], undefined, thread, "disconnected", null, onLaptop],
      [[pc], undefined, otherFolder, "disconnected", null, { env: "env-pc" }],
    ] as const;
    for (const [projects, page, at, status, member, search] of cases)
      expect(resolveActiveCheckout(projects, groupOf(projects), page, at, online)).toEqual({
        status,
        member,
        search,
      });
    const away = (page: typeof onLaptop | {} | undefined, at: typeof thread | null) =>
      resolveActiveCheckout(both, groupOf(both), page, at, ["env-pc"]);
    const offline = { status: "disconnected", member: null, search: onLaptop };
    expect(away(onLaptop, null)).toEqual(offline);
    expect(away(undefined, thread)).toEqual(offline);
    expect(away({}, null).status).toBe("choose");
  });

  it("opens a thread's folder through any live record of it, never an archived or scratch one", () => {
    const winner = { id: "p1", environmentId: "env-pc", workspaceRoot: "C:\\work\\site" };
    const duplicate = { ...winner, id: "p2", workspaceRoot: "c:/work/site/" };
    const online = ["env-pc"];
    const thread = { environmentId: "env-pc", projectId: "p2" };
    const folder = { env: "env-pc", root: winner.workspaceRoot };
    const resolved = { status: "resolved", member: winner, search: folder };
    const locked = { status: "disconnected", member: null };
    const cases = [
      [duplicate, resolved],
      [{ ...duplicate, archivedAt: "x" }, locked],
      [{ ...duplicate, isScratch: true }, locked],
    ] as const;
    for (const [record, expected] of cases) {
      const records = [winner, record];
      const group = groupOf([winner], records);
      expect(resolveActiveCheckout(records, group, undefined, thread, online)).toMatchObject(
        expected,
      );
      // The page has one folder to open, so its two records never ask which one to use.
      expect(resolveActiveCheckout(records, group, {}, null, online)).toEqual(resolved);
    }
    // A record of the same folder that is grouped elsewhere is another project's.
    const alone = groupOf([winner]);
    expect(
      resolveActiveCheckout([winner, duplicate], alone, undefined, thread, online),
    ).toMatchObject(locked);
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

  it("bounds room notes to one line", () => {
    const longNote = formatDirectModeRoomNote("maker", "a\n\nb ".repeat(600), "direct_message");
    expect(longNote.length).toBeLessThanOrEqual(1_200);
    expect(longNote).not.toContain("\n");
  });
});
