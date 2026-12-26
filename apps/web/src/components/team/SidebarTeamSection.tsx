import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { useMatch, useNavigate, useRouter } from "@tanstack/react-router";
import * as Hash from "effect/Hash";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import { StarIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { namedClipboardTarget, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  isBotQuickDmPinned,
  scopeWorkflowsToWorkspace,
  toggleBotQuickDmPin,
} from "../jeongu/jeonguBotsHome.logic";
import { BotLifecycleNotice } from "../jeongu/JeonGuBotLifecycle";
import { openJeonGuPanel } from "../jeongu/jeonguPanelCoordination";
import { SpecialistErrRow } from "../jeongu/JeonGuSpecialistReadOnlyThread";
import { useBotLifecycle, type BotLifecycle } from "../jeongu/useBotLifecycle";
import { toastManager } from "../ui/toast";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { teamState, type TeamState } from "./team.logic";
import {
  LIVE_TEAM_FILES,
  useProjectTeamQuery,
  type TeamBot,
  type TeamFiles,
  type TeamPlace,
} from "./useProjectTeams";

const BOT_ROW_CLASS_NAME =
  "flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md py-1 pl-2 text-left text-xs text-sidebar-muted-foreground";

const BOT_COLORS = [
  "bg-info-foreground",
  "bg-success-foreground",
  "bg-guest-foreground",
  "bg-warning-foreground",
  "bg-error-foreground",
];
type OpenPendingRun = (environmentId: EnvironmentId, runId: string, workspaceRoot: string) => void;

/** What the team rows read from an environment: its team folders and its live workflow runs. */
export interface TeamSources {
  readonly files: TeamFiles;
  readonly workflowsLive: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown>>;
}

const LIVE_TEAM_SOURCES: TeamSources = {
  files: LIVE_TEAM_FILES,
  workflowsLive: serverEnvironment.workflowsLive,
};

/** The section for the given project, reading its team through `sources`. */
export function SidebarTeams(props: {
  readonly projectKey?: string;
  readonly project: {
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly title: string;
    readonly workspaceRoot: string;
  };
  readonly workflowEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly sources?: TeamSources;
  readonly onNavigate?: (() => void) | undefined;
  readonly hideSectionHeader?: boolean;
  readonly onOpenPendingRun?: OpenPendingRun;
}) {
  const { project } = props;
  const activeBotId = useMatch({
    from: "/_chat/bots/$projectKey",
    shouldThrow: false,
    select: ({ params, search }) =>
      params.projectKey === props.projectKey ? search.bot : undefined,
  });
  return (
    <ProjectTeam
      key={`${project.environmentId}:${project.id}`}
      projectKey={props.projectKey}
      projectId={project.id}
      title={project.title}
      place={{ environmentId: project.environmentId, cwd: project.workspaceRoot }}
      workflowEnvironmentIds={props.workflowEnvironmentIds}
      sources={props.sources ?? LIVE_TEAM_SOURCES}
      onNavigate={props.onNavigate}
      hideSectionHeader={props.hideSectionHeader ?? false}
      onOpenPendingRun={props.onOpenPendingRun}
      activeBotId={activeBotId}
    />
  );
}

function ProjectTeam(props: {
  readonly projectKey?: string | undefined;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly place: TeamPlace;
  readonly workflowEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly sources: TeamSources;
  readonly onNavigate?: (() => void) | undefined;
  readonly hideSectionHeader: boolean;
  readonly onOpenPendingRun: OpenPendingRun | undefined;
  readonly activeBotId: string | undefined;
}) {
  const navigate = useNavigate();
  const team = useProjectTeamQuery(props.place, props.sources.files);
  const { members } = team;
  const live = useEnvironmentQuery(
    members.length > 0 && props.workflowEnvironmentIds.includes(props.place.environmentId)
      ? props.sources.workflowsLive({ environmentId: props.place.environmentId, input: {} })
      : null,
  );
  const lifecycle = useBotLifecycle({
    environmentId: props.place.environmentId,
    projectId: props.projectId,
    onChanged: team.refresh,
  });
  const notice = team.error ? (
    <SpecialistErrRow msg={team.error} onRetry={team.refresh} />
  ) : team.isPending ? (
    "Loading bots…"
  ) : null;
  const status = notice && (
    <li
      data-team-unknown={members.length === 0 || undefined}
      className="list-none px-2 text-xs wrap-anywhere text-sidebar-muted-foreground"
    >
      {notice}
    </li>
  );
  if (members.length === 0) return status;
  const scoped = scopeWorkflowsToWorkspace(
    live.data?.runs ?? [],
    live.data?.questions ?? [],
    props.place.cwd,
  );
  return (
    <>
      {!props.hideSectionHeader && (
        <li className="flex list-none items-baseline gap-1.5 px-2.5 pt-1.5 pb-0.5 text-xs text-sidebar-muted-foreground">
          <span className="font-medium text-sidebar-foreground">
            <T context="sidebar section: a project's bots">Team</T>
          </span>
          <span className="min-w-0 flex-1 truncate">{props.title}</span>
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-sm px-1 text-xs text-sidebar-muted-foreground hover:text-sidebar-foreground"
            onClick={() => {
              props.onNavigate?.();
              void navigate({ to: "/workflows", search: { env: props.place.environmentId } });
            }}
          >
            <T context="sidebar section: open the workflows inbox">Workflows</T>
          </button>
        </li>
      )}
      {status}
      {(lifecycle.error ?? lifecycle.note) !== null && (
        <li className="list-none px-2">
          <BotLifecycleNotice lifecycle={lifecycle} />
        </li>
      )}
      {members.map((member) =>
        member.kind === "bot" ? (
          <TeamBotRow
            key={member.bot.id}
            projectKey={props.projectKey}
            member={member}
            lifecycle={lifecycle}
            environmentId={props.place.environmentId}
            workspaceRoot={props.place.cwd}
            state={teamState(member.bot, scoped.runs, scoped.questions)}
            onNavigate={props.onNavigate}
            onOpenPendingRun={props.onOpenPendingRun}
            active={props.activeBotId === member.bot.id}
          />
        ) : (
          <li
            key={member.file}
            className="flex h-9 list-none items-center gap-1.5 px-2.5 text-sm text-sidebar-muted-foreground"
          >
            <span className="shrink-0">
              <T>Profile unreadable</T>
            </span>
            <span className="min-w-0 truncate text-xs">{member.file}</span>
          </li>
        ),
      )}
      {!props.hideSectionHeader && (
        <li aria-hidden className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60" />
      )}
    </>
  );
}

function TeamBotRow(props: {
  readonly projectKey?: string | undefined;
  readonly member: TeamBot;
  readonly lifecycle: BotLifecycle;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly state: TeamState;
  readonly onNavigate?: (() => void) | undefined;
  readonly onOpenPendingRun: OpenPendingRun | undefined;
  readonly active: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { bot, picture, thread } = props.member;
  const quickPins = useClientSettings((s) => s.botQuickDmPins);
  const pinTarget = {
    environmentId: props.environmentId,
    workspaceRoot: props.workspaceRoot,
    botId: bot.id,
  };
  const pinned = isBotQuickDmPinned(quickPins, pinTarget);
  const current = thread.current;
  const pendingRunId = props.state.state === "waiting" ? (props.state.pendingRunId ?? null) : null;
  const openBot = (threadId?: string) => {
    props.onNavigate?.();
    if (props.projectKey) {
      void navigate({
        to: "/bots/$projectKey",
        params: { projectKey: props.projectKey },
        search: {
          bot: bot.id,
          env: props.environmentId,
          root: props.workspaceRoot,
          ...(threadId ? { thread: threadId } : {}),
        },
      });
      return;
    }
    const target = threadId ?? current;
    if (target !== null) openThread(target);
  };
  const openThread = (threadId: string) => {
    props.onNavigate?.();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(props.environmentId, ThreadId.make(threadId))),
      ...(props.projectKey ? { search: { scope: props.projectKey } } : {}),
    });
  };
  const togglePin = () =>
    void persistClientSettingsUpdate((cur) => ({
      ...cur,
      botQuickDmPins: toggleBotQuickDmPin(cur.botQuickDmPins, pinTarget),
    })).catch(() => undefined);
  const inspect = () => {
    if (props.active) {
      props.onNavigate?.();
      openJeonGuPanel("bot");
      return;
    }
    // The page being left closes the panel as it unmounts, so open it once the bot's page is up.
    const stop = router.subscribe("onResolved", ({ toLocation }) => {
      stop();
      if ("bot" in toLocation.search && toLocation.search.bot === bot.id) openJeonGuPanel("bot");
    });
    openBot();
  };
  const showMenu = async (event: MouseEvent) => {
    event.preventDefault();
    const { lifecycle, projectKey } = props;
    const mention = `@${bot.id}`;
    // oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md
    const clicked = await readLocalApi()
      ?.contextMenu.show(
        [
          { id: "open", label: "Open specialist view", disabled: !projectKey },
          { id: "thread", label: "Open current thread", disabled: current === null },
          pinned
            ? { id: "pin", label: "Unpin from Quick DMs", icon: "pin-off" }
            : { id: "pin", label: "Pin to Quick DMs", icon: "pin" },
          { id: "inspect", label: "Inspect guardrails & memory", disabled: !projectKey },
          { id: "copy", label: "Copy @mention", icon: "copy" },
          ...(bot.id === "coordinator"
            ? []
            : ([
                {
                  id: "pause",
                  label: bot.paused ? "Resume bot" : "Pause bot",
                  disabled: !lifecycle.canPause,
                  separatorBefore: true,
                },
                {
                  id: "retire",
                  label: "Retire bot…",
                  icon: "archive",
                  disabled: !lifecycle.canRetire,
                },
              ] as const)),
          { id: "setup", label: "Edit team in Setup…", icon: "settings", separatorBefore: true },
        ],
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .catch(() => null);
    switch (clicked) {
      case "open":
        return openBot();
      case "thread":
        return current === null ? undefined : openThread(current);
      case "pin":
        return togglePin();
      case "inspect":
        return inspect();
      case "copy":
        return void writeTextToClipboard(mention, namedClipboardTarget(mention)).catch(() =>
          toastManager.add({ type: "error", title: `Could not copy ${mention}` }),
        );
      case "pause":
        return void lifecycle.setPaused(bot.id, !bot.paused);
      case "retire":
        return void lifecycle.retire(bot.id, bot.name);
      case "setup":
        props.onNavigate?.();
        return void navigate({
          to: "/bots/setup",
          search: { project: projectKey, env: props.environmentId, root: props.workspaceRoot },
        });
    }
    // oxlint-enable t3code/no-untranslated-copy
  };
  const rowContent = (
    <>
      {picture === null ? (
        <span
          aria-hidden
          className={cn(
            "grid size-6 shrink-0 place-items-center rounded-md text-xs font-semibold text-background",
            BOT_COLORS[Math.abs(Hash.string(bot.id)) % BOT_COLORS.length],
          )}
        >
          {bot.primary ? "★" : [...bot.name.trim()][0]?.toUpperCase()}
        </span>
      ) : (
        <img src={picture} alt="" className="size-6 shrink-0 rounded-full" />
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-sidebar-foreground">{bot.name}</span>
        {bot.paused ? (
          <span className="block truncate text-2xs text-warning-foreground">
            <T context="sidebar bot row that is paused">Paused</T>
          </span>
        ) : current === null ? (
          <span className="block truncate text-2xs text-sidebar-muted-foreground/80">
            <T context="sidebar bot row without an active thread">No thread yet</T>
          </span>
        ) : (
          <span className="block truncate text-2xs">{bot.job}</span>
        )}
      </span>
    </>
  );
  return (
    <li
      className="list-none"
      data-team-bot={bot.id}
      onContextMenu={(event) => void showMenu(event)}
    >
      <div
        className={cn(
          "flex items-center gap-1 rounded-md pr-1",
          props.active
            ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border"
            : "hover:bg-sidebar-row-hover",
        )}
      >
        {props.projectKey || current !== null ? (
          <button
            type="button"
            aria-current={props.active ? "page" : undefined}
            className={cn(BOT_ROW_CLASS_NAME, "cursor-pointer")}
            onClick={() => openBot()}
          >
            {rowContent}
          </button>
        ) : (
          <div className={BOT_ROW_CLASS_NAME}>{rowContent}</div>
        )}
        {pendingRunId !== null ? (
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-full bg-warning/16 px-1.5 py-0.5 text-2xs font-medium text-warning-foreground hover:bg-warning/24"
            onClick={() => {
              if (props.onOpenPendingRun) {
                props.onOpenPendingRun(props.environmentId, pendingRunId, props.workspaceRoot);
                return;
              }
              props.onNavigate?.();
              void navigate({
                to: "/workflows",
                search: { env: props.environmentId, run: pendingRunId },
              });
            }}
          >
            <T context="the workflow run waits on a person">Needs you</T>
          </button>
        ) : props.state.state === "working" ? (
          <span className="shrink-0 px-2 text-xs text-sidebar-muted-foreground">
            {gt({ context: "thread status" })`Working`}
          </span>
        ) : null}
        <button
          type="button"
          aria-pressed={pinned}
          aria-label={pinned ? gt`Unpin ${bot.id}` : gt`Pin ${bot.id}`}
          onClick={togglePin}
          className="shrink-0 cursor-pointer rounded-sm p-1 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <StarIcon
            className={cn(
              "size-3.5",
              pinned ? "fill-current text-warning" : "text-sidebar-muted-foreground",
            )}
          />
        </button>
      </div>
      {thread.history.length > 0 ? (
        <details className="px-2.5 pb-1 text-xs text-sidebar-muted-foreground">
          <summary className="cursor-pointer hover:text-sidebar-foreground">
            <T context="a bot's earlier threads">Earlier</T>
          </summary>
          <ul className="pl-2">
            {thread.history.map((entry) => (
              <li key={entry.threadId} className="list-none">
                <button
                  type="button"
                  className="w-full truncate py-0.5 text-left hover:text-sidebar-foreground"
                  onClick={() => openBot(entry.threadId)}
                >
                  {entry.reason ?? entry.threadId}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}
