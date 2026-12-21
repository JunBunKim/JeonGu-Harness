import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId, type WorkflowRunsSnapshot } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import type { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { PinIcon } from "lucide-react";

import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import {
  isBotQuickDmPinned,
  scopeWorkflowsToWorkspace,
  toggleBotQuickDmPin,
} from "../jeongu/jeonguBotsHome.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { teamState, type TeamState } from "./team.logic";
import {
  LIVE_TEAM_FILES,
  useProjectTeam,
  type TeamBot,
  type TeamFiles,
  type TeamPlace,
} from "./useProjectTeams";

const BOT_ROW_CLASS_NAME =
  "flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground";

const STATIC_BOT_ROW_CLASS_NAME =
  "flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm text-sidebar-muted-foreground";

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

/** The section for the given projects, reading each team through `sources`. */
export function SidebarTeams(props: {
  readonly projectKey?: string;
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly environmentId: EnvironmentId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly archivedAt?: string | null | undefined;
    readonly isScratch?: boolean | undefined;
  }>;
  readonly workflowEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly sources?: TeamSources;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const sources = props.sources ?? LIVE_TEAM_SOURCES;
  const active = props.projects.filter((p) => p.archivedAt == null && !p.isScratch);
  return (
    <>
      {active.map((project) => (
        <ProjectTeam
          key={`${project.environmentId}:${project.id}`}
          projectKey={props.projectKey}
          title={project.title}
          place={{ environmentId: project.environmentId, cwd: project.workspaceRoot }}
          workflowEnvironmentIds={props.workflowEnvironmentIds}
          sources={sources}
          onNavigate={props.onNavigate}
        />
      ))}
    </>
  );
}

function ProjectTeam(props: {
  readonly projectKey?: string | undefined;
  readonly title: string;
  readonly place: TeamPlace;
  readonly workflowEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly sources: TeamSources;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const members = useProjectTeam(props.place, props.sources.files);
  const live = useEnvironmentQuery(
    members.length > 0 && props.workflowEnvironmentIds.includes(props.place.environmentId)
      ? props.sources.workflowsLive({ environmentId: props.place.environmentId, input: {} })
      : null,
  );
  if (members.length === 0) return null;
  const scoped = scopeWorkflowsToWorkspace(
    live.data?.runs ?? [],
    live.data?.questions ?? [],
    props.place.cwd,
  );
  return (
    <>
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
      {members.map((member) =>
        member.kind === "bot" ? (
          <TeamBotRow
            key={member.bot.id}
            projectKey={props.projectKey}
            member={member}
            environmentId={props.place.environmentId}
            workspaceRoot={props.place.cwd}
            state={teamState(member.bot, scoped.runs, scoped.questions)}
            onNavigate={props.onNavigate}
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
      <li aria-hidden className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60" />
    </>
  );
}

function TeamBotRow(props: {
  readonly projectKey?: string | undefined;
  readonly member: TeamBot;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly state: TeamState;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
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
  const rowContent = (
    <>
      {picture === null ? (
        <span aria-hidden className="size-6 shrink-0 rounded-full bg-sidebar-border" />
      ) : (
        <img src={picture} alt="" className="size-6 shrink-0 rounded-full" />
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sidebar-foreground">{bot.name}</span>
        <span className="block truncate text-xs">{bot.job}</span>
        {bot.paused ? (
          <span className="block truncate text-2xs text-warning-foreground">
            <T context="sidebar bot row that is paused">Paused</T>
          </span>
        ) : current === null ? (
          <span className="block truncate text-2xs text-sidebar-muted-foreground/80">
            <T context="sidebar bot row without an active thread">No thread yet</T>
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <li className="list-none" data-team-bot={bot.id}>
      <div className="flex items-center gap-1 pr-1.5">
        {props.projectKey || current !== null ? (
          <button type="button" className={BOT_ROW_CLASS_NAME} onClick={() => openBot()}>
            {rowContent}
          </button>
        ) : (
          <div className={STATIC_BOT_ROW_CLASS_NAME}>{rowContent}</div>
        )}
        {pendingRunId !== null ? (
          <button
            type="button"
            className="shrink-0 rounded-full bg-warning/16 px-2 py-0.5 text-xs font-medium text-warning-foreground hover:bg-warning/24"
            onClick={() => {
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
          onClick={() =>
            void persistClientSettingsUpdate((cur) => ({
              ...cur,
              botQuickDmPins: toggleBotQuickDmPin(cur.botQuickDmPins, pinTarget),
            })).catch(() => undefined)
          }
          className="shrink-0 cursor-pointer rounded-sm p-1 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <PinIcon className={`size-3.5 ${pinned ? "fill-current text-sidebar-foreground" : ""}`} />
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
