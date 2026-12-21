// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { parseScopeSearchParam } from "../components/jeongu/jeonguScopeRail.logic";
import {
  parseProjectBotLens,
  type ProjectBotLens,
} from "../components/jeongu/jeonguTeamRoom.logic";
import { JeonGuTeamRoomView } from "../components/jeongu/JeonGuTeamRoomView";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";

function BotProjectPage() {
  const { projectKey } = Route.useParams();
  const { bot, env, root, lens } = Route.useSearch();
  const navigate = Route.useNavigate();
  const project = useSidebarProjectGroups().find(
    (group) => !group.archived && !group.isScratch && group.projectKey === projectKey,
  );
  if (!project)
    return (
      <JeonGuBotRouteShell
        parentLink
        title={projectKey}
        description="This project key does not match an active workspace project."
      />
    );
  const live = project.memberProjects.filter((m) => m.archivedAt == null && !m.isScratch);
  if (!bot)
    return (
      <JeonGuTeamRoomView
        key={`${project.projectKey}:${env ?? ""}:${root ?? ""}`}
        projectKey={project.projectKey}
        displayName={project.displayName}
        members={live}
        lens={lens ?? "room"}
        onLens={(next) =>
          void navigate({
            search: (prev) => ({ ...prev, lens: next === "room" ? undefined : next }),
          })
        }
        initialEnv={env}
        initialRoot={root}
      />
    );
  const member =
    env && root
      ? (live.find(
          (m) => m.environmentId === env && normPath(m.workspaceRoot) === normPath(root),
        ) ?? null)
      : null;
  const scoped = Boolean(env && root);
  return (
    <JeonGuBotRouteShell
      parentLink
      title={`${project.displayName} · ${bot}`}
      description={
        scoped && !member
          ? "The pinned workspace checkout is not currently active in this project."
          : member
            ? `Direct specialist view for ${bot} in ${project.displayName} (${member.workspaceRoot}).`
            : `Direct specialist view for ${bot} in ${project.displayName}.`
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$projectKey")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    bot?: string | undefined;
    env?: string | undefined;
    root?: string | undefined;
    lens?: ProjectBotLens | undefined;
  } => {
    const [bot, env, root] = [
      parseScopeSearchParam(raw.bot),
      parseScopeSearchParam(raw.env),
      parseScopeSearchParam(raw.root),
    ];
    const lens = parseProjectBotLens(raw.lens);
    return {
      ...(bot ? { bot } : {}),
      ...(env ? { env } : {}),
      ...(root ? { root } : {}),
      ...(lens !== "room" ? { lens } : {}),
    };
  },
  component: BotProjectPage,
});
