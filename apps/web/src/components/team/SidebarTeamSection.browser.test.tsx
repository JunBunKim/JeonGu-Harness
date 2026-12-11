import { EnvironmentId, ProjectId, type WorkflowRunsSnapshot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useProjects } from "../../state/entities";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { SidebarTeamSection } from "./SidebarTeamSection";

const fixture = vi.hoisted(() => {
  const coordinator = {
    id: "coordinator",
    name: "Coordinator",
    job: "The one bot you talk to.",
    primary: true,
    order: 5,
    picture: "picture.svg",
    model: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
    may: ["read the project's files"],
    mayNot: ["edit any file"],
  };
  const reviewer = {
    ...coordinator,
    id: "shot-reviewer",
    name: "Shot reviewer",
    job: "Reads the shot.",
    primary: false,
    order: 1,
  };
  const files = new Map<string, string>([
    ["team/coordinator/profile.json", JSON.stringify(coordinator)],
    [
      "team/coordinator/thread.json",
      JSON.stringify({
        current: "mcp:current",
        history: [
          {
            threadId: "mcp:old",
            from: "2026-12-08T15:57:28Z",
            to: "2026-12-08T20:40:52Z",
            reason: "first thread",
          },
        ],
      }),
    ],
    ["team/coordinator/picture.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"],
    ["team/shot-reviewer/profile.json", JSON.stringify(reviewer)],
    ["team/broken/profile.json", "{ not json"],
  ]);
  const entries = [
    { path: "team/README.md", kind: "file" },
    { path: "team/shot-reviewer", kind: "directory" },
    { path: "team/broken", kind: "directory" },
    { path: "team/coordinator", kind: "directory" },
  ];
  const snapshot = {
    workflows: [],
    runs: [
      {
        runId: "decision-1",
        workflow: "bot-team-decision",
        version: 2,
        title: "Opening shot",
        status: "waiting",
        detail: null,
        result: null,
        pauses: 0,
        retired: false,
        resumesAt: null,
        parentRunId: "question-1",
        parentStep: "decision",
        tags: ["bot-team", "bot:coordinator", "waiting:coordinator"],
        startedAt: "2026-12-08T20:40:00.000Z",
        updatedAt: "2026-12-08T20:40:00.000Z",
        endedAt: null,
      },
    ],
    questions: [
      {
        runId: "decision-1",
        name: "decision",
        request: {},
        askedAt: "2026-12-08T20:40:00.000Z",
        thread: null,
      },
    ],
  };
  return { files, entries, snapshot };
});

vi.mock("../../state/entities", { spy: true });
vi.mock("../workflows/useWorkflowEnvironmentIds", { spy: true });
vi.mock("../../state/projects", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    projectEnvironment: {
      listEntries: () =>
        Atom.make(AsyncResult.success({ entries: fixture.entries, truncated: false })),
      readFile: (request: { input: { relativePath: string } }) => {
        const contents = fixture.files.get(request.input.relativePath);
        return Atom.make(
          AsyncResult.success({
            relativePath: request.input.relativePath,
            contents: contents ?? "",
            byteLength: contents?.length ?? 0,
            truncated: false,
            exists: contents !== undefined,
          }),
        );
      },
    },
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: () => Atom.make(AsyncResult.success(fixture.snapshot as WorkflowRunsSnapshot)),
    },
  };
});

describe("SidebarTeamSection", () => {
  it("opens a bot's thread from its row and the card waiting on jbk from Needs you", async () => {
    vi.mocked(useProjects).mockReturnValue([
      {
        id: ProjectId.make("pilot"),
        environmentId: EnvironmentId.make("local"),
        title: "Halved It pilot",
        workspaceRoot: "C:/pilot/project",
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
        scripts: [],
      },
    ]);
    vi.mocked(useWorkflowEnvironmentIds).mockReturnValue([EnvironmentId.make("local")]);
    await using screen = await render(
      <ul>
        <SidebarTeamSection />
      </ul>,
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const coordinator = screen.getByRole("button", { name: /Coordinator/ });
    await expect.element(coordinator).toBeVisible();
    await expect.element(screen.getByText("Profile unreadable")).toBeVisible();
    const order = [...document.querySelectorAll("[data-team-bot]")].map((row) =>
      row.getAttribute("data-team-bot"),
    );
    expect(order).toEqual(["coordinator", "shot-reviewer"]);

    await userEvent.click(coordinator);
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: "mcp:current" },
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Needs you" }));
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/workflows", search: { env: "local", run: "decision-1" } }),
    );

    const reviewerRow = document.querySelector('li[data-team-bot="shot-reviewer"]');
    expect(reviewerRow).not.toBeNull();
    expect(reviewerRow!.querySelector("button")).toBeNull();
    expect(reviewerRow!.textContent).toContain("No thread yet");

    const workflowsButton = screen.getByRole("button", { name: "Workflows" });
    await expect.element(workflowsButton).toBeVisible();
    await userEvent.click(workflowsButton);
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/workflows", search: { env: "local" } }),
    );
  });

  it("still shows the Workflows link when zero Needs you pills are open", async () => {
    const savedQuestions = fixture.snapshot.questions;
    fixture.snapshot.questions = [];
    try {
      vi.mocked(useProjects).mockReturnValue([
        {
          id: ProjectId.make("pilot"),
          environmentId: EnvironmentId.make("local"),
          title: "Halved It pilot",
          workspaceRoot: "C:/pilot/project",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
          scripts: [],
        },
      ]);
      vi.mocked(useWorkflowEnvironmentIds).mockReturnValue([EnvironmentId.make("local")]);
      await using screen = await render(
        <ul>
          <SidebarTeamSection />
        </ul>,
      );
      const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
      const workflowsButton = screen.getByRole("button", { name: "Workflows" });
      await expect.element(workflowsButton).toBeVisible();
      await userEvent.click(workflowsButton);
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({ to: "/workflows", search: { env: "local" } }),
      );
    } finally {
      fixture.snapshot.questions = savedQuestions;
    }
  });

  it("shows Working during live agent wait and navigates when an Earlier thread is clicked", async () => {
    const savedQuestions = fixture.snapshot.questions;
    const savedRuns = fixture.snapshot.runs;
    fixture.snapshot.questions = [];
    fixture.snapshot.runs = [
      {
        runId: "q-live",
        workflow: "bot-team-question",
        status: "waiting",
        title: "Question",
        detail: "agent review",
        tags: ["bot-team", "now:shot-reviewer"],
        startedAt: "2026-12-10T20:00:00.000Z",
        endedAt: null,
        waiting: null,
        error: null,
      },
    ];
    try {
      vi.mocked(useProjects).mockReturnValue([
        {
          id: ProjectId.make("pilot"),
          environmentId: EnvironmentId.make("local"),
          title: "Halved It pilot",
          workspaceRoot: "C:/pilot/project",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
          scripts: [],
        },
      ]);
      vi.mocked(useWorkflowEnvironmentIds).mockReturnValue([EnvironmentId.make("local")]);
      await using screen = await render(
        <ul>
          <SidebarTeamSection />
        </ul>,
      );
      const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
      const reviewerRow = document.querySelector('li[data-team-bot="shot-reviewer"]');
      expect(reviewerRow?.textContent).toContain("Working");

      const earlierSummary = screen.getByText("Earlier");
      await userEvent.click(earlierSummary);
      const oldThreadBtn = screen.getByRole("button", { name: "first thread" });
      await userEvent.click(oldThreadBtn);
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/$environmentId/$threadId",
          params: expect.objectContaining({ threadId: "mcp:old" }),
        }),
      );
    } finally {
      fixture.snapshot.questions = savedQuestions;
      fixture.snapshot.runs = savedRuns;
    }
  });
});
