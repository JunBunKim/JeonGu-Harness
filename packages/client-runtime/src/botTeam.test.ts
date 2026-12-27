import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  botChatLock,
  checkBotThread,
  hasBotsOn,
  isBotProfileProblem,
  parseBotProfile,
  parseThreadPointer,
  scopeWorkflowsToWorkspace,
  sortTeam,
  teamState,
  type Bot,
} from "./botTeam.ts";
import { botStatus, recentBotRuns } from "./state/botTeam.ts";

const profile = {
  id: "coordinator",
  name: "Coordinator",
  job: "The one bot you talk to.",
  primary: true,
  order: 0,
  picture: "picture.svg",
  model: {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  may: ["read the project's files"],
  mayNot: ["edit, write or delete any file"],
};
const FILE = "team/coordinator/profile.json";

const bot = (id: string, primary: boolean, order: number): Bot => ({
  ...profile,
  id,
  name: id,
  primary,
  order,
});

const run = (
  runId: string,
  status: WorkflowRun["status"],
  tags: ReadonlyArray<string>,
  detail: string | null = null,
  endedAt: string | null = null,
): WorkflowRun => ({
  runId,
  workflow: "bot-team-question",
  version: 1,
  title: runId,
  status,
  detail,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  tags: [...tags],
  startedAt: "2026-12-08T20:00:00.000Z",
  updatedAt: "2026-12-08T20:00:00.000Z",
  endedAt,
});
const question = (runId: string, askedAt: string): WorkflowQuestion => ({
  runId,
  name: "decision",
  request: { title: "Opening shot" },
  askedAt,
  thread: null,
});

describe("parseBotProfile", () => {
  it("reads a valid profile", () => {
    expect(parseBotProfile(JSON.stringify(profile), FILE)).toEqual(profile);
  });

  it("names the file and field when the name is missing", () => {
    const { name: _name, ...withoutName } = profile;
    expect(parseBotProfile(JSON.stringify(withoutName), FILE)).toEqual({
      file: FILE,
      error: `${FILE}: name is missing or not valid`,
    });
  });

  it("names the file when it is not JSON", () => {
    expect(parseBotProfile("{ not json", FILE)).toEqual({
      file: FILE,
      error: `${FILE}: is not JSON`,
    });
  });

  it("refuses a profile whose id is not its folder's name", () => {
    expect(parseBotProfile(JSON.stringify({ ...profile, id: "chief" }), FILE)).toEqual({
      file: FILE,
      error: `${FILE}: id is not the folder's name (coordinator)`,
    });
  });

  it("handles non-object JSON, omitted model options, bad model, flat file path, and problem guard", () => {
    const valid = parseBotProfile(
      JSON.stringify({
        ...profile,
        model: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      }),
      FILE,
    );
    expect(isBotProfileProblem(valid)).toBe(false);
    const badRoot = parseBotProfile("[]", FILE);
    expect(isBotProfileProblem(badRoot)).toBe(true);
    expect(
      isBotProfileProblem(parseBotProfile(JSON.stringify({ ...profile, model: "bad" }), FILE)),
    ).toBe(true);
    expect(isBotProfileProblem(parseBotProfile(JSON.stringify(profile), "profile.json"))).toBe(
      true,
    );
    expect(parseThreadPointer(JSON.stringify({ current: " t1 ", history: "bad" }))).toEqual({
      current: "t1",
      history: [],
    });
  });
});

describe("parseThreadPointer", () => {
  it("reads the current thread and the earlier ones", () => {
    const pointer = {
      current: "mcp:new",
      since: "2026-12-08T20:40:52.448Z",
      reason: "test 4",
      history: [
        {
          threadId: "mcp:old",
          from: "2026-12-08T15:57:28.258Z",
          to: "2026-12-08T20:40:52.448Z",
          reason: "first",
        },
      ],
    };
    expect(parseThreadPointer(JSON.stringify(pointer))).toEqual({
      current: "mcp:new",
      history: [
        {
          threadId: "mcp:old",
          from: "2026-12-08T15:57:28.258Z",
          to: "2026-12-08T20:40:52.448Z",
          reason: "first",
        },
      ],
    });
  });

  it("treats a missing or unreadable pointer as no thread yet", () => {
    expect(parseThreadPointer(null)).toEqual({ current: null, history: [] });
    expect(parseThreadPointer("{ not json")).toEqual({ current: null, history: [] });
    expect(
      parseThreadPointer(JSON.stringify({ current: 7, history: [{ reason: "no id" }] })),
    ).toEqual({
      current: null,
      history: [],
    });
  });
});

describe("teamState", () => {
  const coordinator = bot("coordinator", true, 0);
  const reviewer = bot("shot-reviewer", false, 1);
  const decision = run("decision-1", "waiting", [
    "bot-team",
    "bot:coordinator",
    "waiting:coordinator",
  ]);

  it("is waiting when an open question is on a run tagged with the bot, and names that run", () => {
    expect(
      teamState(coordinator, [decision], [question("decision-1", "2026-12-08T20:40:00.000Z")]),
    ).toEqual({
      state: "waiting",
      pendingRunId: "decision-1",
    });
  });

  it("names the oldest open question's run when there are several", () => {
    const later = run("decision-2", "waiting", ["bot:coordinator"]);
    const questions = [
      question("decision-2", "2026-12-08T20:50:00.000Z"),
      question("decision-1", "2026-12-08T20:40:00.000Z"),
    ];
    expect(teamState(coordinator, [later, decision], questions).pendingRunId).toBe("decision-1");
  });

  it("is working while a running run says the bot is at work now", () => {
    const review = run("question-1", "running", [
      "bot-team",
      "bot:coordinator",
      "bot:shot-reviewer",
      "now:shot-reviewer",
    ]);
    expect(teamState(reviewer, [review], [])).toEqual({ state: "working" });
    expect(teamState(coordinator, [review], [])).toEqual({ state: "idle" });
  });

  it("is idle when the run that names it is no longer running", () => {
    const ended = run("question-1", "completed", ["bot:shot-reviewer", "now:shot-reviewer"]);
    expect(teamState(reviewer, [ended], [])).toEqual({ state: "idle" });
  });

  it("is idle when the card waits on another bot", () => {
    expect(
      teamState(reviewer, [decision], [question("decision-1", "2026-12-08T20:40:00.000Z")]),
    ).toEqual({ state: "idle" });
  });

  it("ignores a question whose run is not in the list", () => {
    expect(
      teamState(coordinator, [], [question("decision-1", "2026-12-08T20:40:00.000Z")]),
    ).toEqual({ state: "idle" });
  });

  it("replays the BotTeamBroken.tla counterexample: waiting on an agent step is working", () => {
    const agentWait = run(
      "question-1",
      "waiting",
      ["bot-team", "bot:coordinator", "bot:shot-reviewer", "now:shot-reviewer"],
      "agent review",
    );
    expect(teamState(reviewer, [agentWait], [])).toEqual({ state: "working" });
    expect(teamState(coordinator, [agentWait], [])).toEqual({ state: "idle" });
  });

  it("conforms to every row of the BotTeam.tla badge table across all 7 TypeOK statuses", () => {
    type Case = {
      readonly label: string;
      readonly runs: ReadonlyArray<WorkflowRun>;
      readonly questions: ReadonlyArray<WorkflowQuestion>;
      readonly expectedReviewer: "idle" | "working" | "waiting";
      readonly expectedCoordinator: "idle" | "working" | "waiting";
    };
    const q = [question("decision-1", "2026-12-08T20:40:00.000Z")];
    const cases: ReadonlyArray<Case> = [
      {
        label: "none (no active run)",
        runs: [],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "idle",
      },
      {
        label: "running with now:shot-reviewer",
        runs: [run("q1", "running", ["bot:shot-reviewer", "now:shot-reviewer"], "step team")],
        questions: [],
        expectedReviewer: "working",
        expectedCoordinator: "idle",
      },
      {
        label: "running with now:coordinator",
        runs: [run("q1", "running", ["bot:coordinator", "now:coordinator"], "step check-brief")],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "working",
      },
      {
        label: "agent_wait (waiting + detail agent review) with now:shot-reviewer",
        runs: [
          run(
            "q1",
            "waiting",
            ["bot:coordinator", "bot:shot-reviewer", "now:shot-reviewer"],
            "agent review",
          ),
        ],
        questions: [],
        expectedReviewer: "working",
        expectedCoordinator: "idle",
      },
      {
        label: "agent_wait (waiting + detail agent check) with now:coordinator",
        runs: [
          run(
            "q1",
            "waiting",
            ["bot:coordinator", "bot:shot-reviewer", "now:coordinator"],
            "agent check",
          ),
        ],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "working",
      },
      {
        label:
          "ask_wait (waiting + open question) gives Needs you precedence even if now:coordinator is set",
        runs: [
          run("decision-1", "waiting", ["bot:coordinator", "now:coordinator"], "ask decision-1"),
        ],
        questions: q,
        expectedReviewer: "idle",
        expectedCoordinator: "waiting",
      },
      {
        label: "sleep_wait (waiting + detail sleep pause-1) is idle even if now tag present",
        runs: [
          run("decision-1", "waiting", ["bot:coordinator", "now:coordinator"], "sleep pause-1"),
        ],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "idle",
      },
      {
        label: "paused is idle even when now:shot-reviewer is set",
        runs: [run("q1", "paused", ["bot:shot-reviewer", "now:shot-reviewer"], "agent review")],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "idle",
      },
      {
        label: "stopped / ended run is idle even if status/detail look active",
        runs: [
          run(
            "q1",
            "stopped",
            ["bot:coordinator", "now:coordinator"],
            "agent check",
            "2026-12-08T20:45:00.000Z",
          ),
          run(
            "q2",
            "waiting",
            ["bot:shot-reviewer", "now:shot-reviewer"],
            "agent review",
            "2026-12-08T20:45:00.000Z",
          ),
        ],
        questions: [],
        expectedReviewer: "idle",
        expectedCoordinator: "idle",
      },
    ];
    for (const entry of cases) {
      expect(
        teamState(reviewer, entry.runs, entry.questions).state,
        `${entry.label} [reviewer]`,
      ).toBe(entry.expectedReviewer);
      expect(
        teamState(coordinator, entry.runs, entry.questions).state,
        `${entry.label} [coordinator]`,
      ).toBe(entry.expectedCoordinator);
    }
  });
});

describe("sortTeam", () => {
  it("puts the primary bot first, then the others by order", () => {
    const sorted = sortTeam([bot("b", false, 2), bot("a", false, 1), bot("coordinator", true, 5)]);
    expect(sorted.map((each) => each.id)).toEqual(["coordinator", "a", "b"]);
  });
});

describe("a bot in one project", () => {
  const reviewer = bot("reviewer", false, 1);
  const here = "project:C:/Work/Site/";
  const started = (each: WorkflowRun, startedAt: string): WorkflowRun => ({ ...each, startedAt });
  const live = {
    workflows: [],
    runs: [
      started(run("old", "completed", ["bot:reviewer", here]), "2026-12-08T10:00:00.000Z"),
      started(run("new", "waiting", ["bot:reviewer", here]), "2026-12-08T12:00:00.000Z"),
      run("other-bot", "running", ["now:maker", here]),
      run("elsewhere", "running", ["now:reviewer", "project:C:/Work/Shorts"]),
    ],
    questions: [question("elsewhere", "2026-12-08T12:00:00.000Z")],
  };

  it("counts only the runs of its own folder", () => {
    expect(botStatus(reviewer, live, "C:/Work/Shorts")).toEqual({ state: "working" });
    expect(botStatus(reviewer, live, "c:\\work\\site")).toEqual({ state: "idle" });
    const recent = recentBotRuns(reviewer, live, "c:\\work\\site");
    expect(recent.map((node) => node.run.runId)).toEqual(["new", "old"]);
    const asked = (cwd: string) =>
      scopeWorkflowsToWorkspace(live.runs, live.questions, cwd).questions.length;
    expect([asked("C:/Work/Site"), asked("C:/Work/Shorts")]).toEqual([0, 1]);
  });

  it("is never called idle without its runs, nor listed while Workflows is off", () => {
    expect(botStatus(reviewer, null, "C:/Work/Site")).toBeNull();
    const computer = (workflowsEnabled: boolean) => ({
      connection: { phase: "connected" },
      serverConfig: { settings: { botsEnabled: true, workflowsEnabled } },
    });
    expect([hasBotsOn(computer(true)), hasBotsOn(computer(false))]).toEqual([true, false]);
  });

  it("opens its chat only once the server confirms it, while the computer is connected", () => {
    const projectId = ProjectId.make("site");
    const thread = { projectId, archivedAt: null, deletedAt: null };
    const lock = (confirmed: boolean, connected = true, refreshing = false) =>
      botChatLock({
        connected,
        refreshing,
        failed: false,
        check: checkBotThread({
          pointerUnreadable: false,
          threadId: "chat",
          state: { status: "live", confirmed },
          thread,
          projectId,
        }),
      });
    expect(lock(true)).toBeNull();
    expect(lock(false)).toMatch(/checking/i);
    expect(lock(true, true, true)).toMatch(/checking/i);
    expect(lock(true, false)).toMatch(/offline/i);
  });
});
