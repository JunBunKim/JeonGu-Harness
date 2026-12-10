import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parseBotProfile, parseThreadPointer, sortTeam, teamState, type Bot } from "./team.logic";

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
): WorkflowRun => ({
  runId,
  workflow: "bot-team-question",
  version: 1,
  title: runId,
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  tags: [...tags],
  startedAt: "2026-12-08T20:00:00.000Z",
  updatedAt: "2026-12-08T20:00:00.000Z",
  endedAt: null,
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
});

describe("sortTeam", () => {
  it("puts the primary bot first, then the others by order", () => {
    const sorted = sortTeam([bot("b", false, 2), bot("a", false, 1), bot("coordinator", true, 5)]);
    expect(sorted.map((each) => each.id)).toEqual(["coordinator", "a", "b"]);
  });
});
