import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectListEntriesResult } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useLocation } from "@tanstack/react-router";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { projectFolderRef } from "../../projectFolderRef";
import { useBotPanelCoordination } from "../jeongu/jeonguPanelCoordination";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarTeams, type TeamSources } from "./SidebarTeamSection";

const fixture = (() => {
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
  ] as const;
  const snapshot: {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<Record<string, unknown>>;
    questions: ReadonlyArray<Record<string, unknown>>;
  } = {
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
        tags: ["bot-team", "project:C:/pilot/project", "bot:coordinator", "waiting:coordinator"],
        startedAt: "2026-12-08T20:40:00.000Z",
        updatedAt: "2026-12-08T20:40:00.000Z",
        endedAt: null,
      },
      {
        runId: "other-project-1",
        workflow: "bot-team-decision",
        status: "running",
        title: "Foreign",
        endedAt: null,
        tags: ["bot-team", "project:C:/other/project", "now:shot-reviewer"],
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
})();

const pilot = {
  id: ProjectId.make("pilot"),
  environmentId: EnvironmentId.make("local"),
  title: "Halved It pilot",
  workspaceRoot: "C:/pilot/project",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
  scripts: [],
};

/**
 * The environment as the section reads it, from the fixture as it stands when called: the team
 * folder's entries and files, and the live workflow runs.
 */
function fixtureSources(): TeamSources {
  const live = Atom.make(AsyncResult.success(fixture.snapshot as unknown as WorkflowRunsSnapshot));
  return {
    files: {
      registry: AtomRegistry.make(),
      listEntries: () =>
        Atom.make(
          AsyncResult.success({
            entries: fixture.entries,
            truncated: false,
          } as unknown as ProjectListEntriesResult),
        ),
      readFile: (request) => {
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
    workflowsLive: () => live,
  };
}

describe("SidebarTeamSection", () => {
  it("opens a bot's thread from its row and the card waiting on jbk from Needs you", async () => {
    await updateClientSettings({ botQuickDmPins: [] });
    await using screen = await render(
      <ul>
        <SidebarTeams
          projectKey="pilot-key"
          project={pilot}
          workflowEnvironmentIds={[EnvironmentId.make("local")]}
          sources={fixtureSources()}
        />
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
        to: "/bots/$projectKey",
        params: { projectKey: "pilot-key" },
        search: { bot: "coordinator", env: "local", root: "C:/pilot/project" },
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Needs you" }));
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/workflows", search: { env: "local", run: "decision-1" } }),
    );

    const reviewerRow = document.querySelector('li[data-team-bot="shot-reviewer"]');
    expect(reviewerRow).not.toBeNull();
    expect(reviewerRow!.textContent).toContain("No thread yet");
    expect(reviewerRow!.textContent).not.toContain("Working");
    await userEvent.click(screen.getByRole("button", { name: /^Shot reviewer/i }));
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/bots/$projectKey",
        params: { projectKey: "pilot-key" },
        search: { bot: "shot-reviewer", env: "local", root: "C:/pilot/project" },
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Pin shot-reviewer" }));
    expect(getClientSettings().botQuickDmPins).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Unpin shot-reviewer" }));
    expect(getClientSettings().botQuickDmPins).toEqual([]);

    const workflowsButton = screen.getByRole("button", { name: "Workflows" });
    await expect.element(workflowsButton).toBeVisible();
    await userEvent.click(workflowsButton);
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/workflows", search: { env: "local" } }),
    );
  });

  it("offers each bot its own menu and keeps Pause and Retire off the coordinator", async () => {
    const rows = (
      <ul>
        <SidebarTeams
          projectKey="pilot-key"
          project={pilot}
          workflowEnvironmentIds={[]}
          sources={fixtureSources()}
        />
      </ul>
    );
    await using screen = await render(rows);
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const item = (name: string) => page.getByRole("menuitem", { name });
    const openMenu = (name: RegExp) =>
      userEvent.click(screen.getByRole("button", { name }), { button: "right" });

    const rightClicked = vi.fn((event: MouseEvent) => event.defaultPrevented);
    document.addEventListener("contextmenu", rightClicked, { once: true });
    await openMenu(/^Coordinator/);
    expect(rightClicked).toHaveReturnedWith(true);
    await expect.element(item("Open current thread")).toBeEnabled();
    expect(page.getByRole("menuitem", { name: /Pause|Resume|Retire/ }).elements()).toEqual([]);
    await userEvent.click(item("Open current thread"));
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/$environmentId/$threadId",
          params: { environmentId: "local", threadId: "mcp:current" },
          search: { scope: "pilot-key" },
        }),
      ),
    );

    await openMenu(/^Shot reviewer/);
    await expect.element(item("Open current thread")).toBeDisabled();
    await expect.element(item("Pause bot")).toBeDisabled();
    await expect.element(item("Retire bot…")).toBeDisabled();
    await userEvent.keyboard("{Escape}");

    const env = pilot.environmentId;
    await screen.rerender(
      <RegistryProvider
        initialValues={[
          [
            serverEnvironment.settingsValueAtom(env),
            { ...DEFAULT_SERVER_SETTINGS, botsEnabled: true },
          ],
          [serverEnvironment.setWorkflowBotPaused.permissionAtom(env), true],
          [serverEnvironment.retireWorkflowBot.permissionAtom(env), true],
        ]}
      >
        {rows}
        <ConfirmDialogHost />
      </RegistryProvider>,
    );
    await openMenu(/^Shot reviewer/);
    await userEvent.click(item("Pause bot"));
    // No server answers here, and the section says so instead of failing silently.
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await openMenu(/^Shot reviewer/);
    await userEvent.click(item("Retire bot…"));
    await expect.element(page.getByText("Retire Shot reviewer?")).toBeVisible();
  });

  it("Inspect opens the panel on the bot's page after the previous page closes its own", async () => {
    const panelRef = projectFolderRef(
      { environmentId: pilot.environmentId, projectId: pilot.id },
      pilot.workspaceRoot,
    );
    function BotPage() {
      const { surfaces, activeSurfaceId, isOpen } = useRightPanelStore((store) =>
        selectThreadRightPanelState(store.byThreadKey, panelRef),
      );
      useBotPanelCoordination(panelRef, isOpen);
      const shown = surfaces.find((surface) => surface.id === activeSurfaceId);
      return (
        <>
          <button
            type="button"
            onClick={() => useRightPanelStore.getState().openBotTab(panelRef, "checks")}
          >
            Open checks
          </button>
          {isOpen && shown?.kind === "bot" && <p>{`Showing ${shown.tab}`}</p>}
        </>
      );
    }
    function Pages() {
      const href = useLocation({ select: (location) => location.href });
      return <BotPage key={href} />;
    }
    await using screen = await render(
      <StrictMode>
        <RegistryContext value={appAtomRegistry}>
          <SidebarProvider>
            <ul>
              <SidebarTeams
                projectKey="pilot-key"
                project={pilot}
                workflowEnvironmentIds={[]}
                sources={fixtureSources()}
              />
            </ul>
            <Pages />
          </SidebarProvider>
        </RegistryContext>
      </StrictMode>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open checks" }));
    await expect.element(page.getByText("Showing checks")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /^Shot reviewer/ }), {
      button: "right",
    });
    await userEvent.click(page.getByRole("menuitem", { name: "Inspect guardrails & memory" }));
    await expect.element(page.getByText("Showing bot")).toBeVisible();
    expect(screen.router!.state.location.search).toMatchObject({ bot: "shot-reviewer" });
  });

  it("offers Retry for a team it cannot read and stays empty only without a team folder", async () => {
    let team: "unreadable" | "missing" | "readable" = "unreadable";
    const sources = (): TeamSources => {
      const { files, workflowsLive } = fixtureSources();
      const listEntries: typeof files.listEntries = (target) => {
        if (team === "readable") return files.listEntries(target);
        if (target.input.directoryPath === "team")
          return Atom.make(AsyncResult.fail(new Error("Access denied.")));
        const entries = team === "missing" ? [] : [{ path: "team", kind: "directory" as const }];
        return Atom.make(AsyncResult.success({ entries, truncated: false }));
      };
      return { files: { ...files, listEntries }, workflowsLive };
    };
    const rows = () => (
      <SidebarTeams project={pilot} workflowEnvironmentIds={[]} sources={sources()} />
    );
    {
      await using screen = await render(rows());
      await expect.element(screen.getByText(/Access denied/)).toBeVisible();
      team = "readable";
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await expect.element(screen.getByText("Shot reviewer")).toBeVisible();
      expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    }
    team = "missing";
    await using screen = await render(rows());
    await vi.waitFor(() => expect(screen.container.textContent).toBe(""));
  });

  it("still shows the Workflows link when zero Needs you pills are open", async () => {
    const savedQuestions = fixture.snapshot.questions;
    fixture.snapshot.questions = [];
    try {
      await using screen = await render(
        <ul>
          <SidebarTeams
            projectKey="pilot-key"
            project={pilot}
            workflowEnvironmentIds={[EnvironmentId.make("local")]}
            sources={fixtureSources()}
          />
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
        tags: ["bot-team", "project:C:/pilot/project", "now:shot-reviewer"],
        startedAt: "2026-12-10T20:00:00.000Z",
        endedAt: null,
        waiting: null,
        error: null,
      },
    ];
    try {
      await using screen = await render(
        <ul>
          <SidebarTeams
            projectKey="pilot-key"
            project={pilot}
            workflowEnvironmentIds={[EnvironmentId.make("local")]}
            sources={fixtureSources()}
          />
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
          to: "/bots/$projectKey",
          params: { projectKey: "pilot-key" },
          search: {
            bot: "coordinator",
            env: "local",
            root: "C:/pilot/project",
            thread: "mcp:old",
          },
        }),
      );
    } finally {
      fixture.snapshot.questions = savedQuestions;
      fixture.snapshot.runs = savedRuns;
    }
  });
});
