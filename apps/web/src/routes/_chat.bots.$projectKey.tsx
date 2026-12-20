// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { parseScopeSearchParam } from "../components/jeongu/jeonguScopeRail.logic";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";

function BotProjectPage() {
  const { projectKey } = Route.useParams();
  const { bot, env, root } = Route.useSearch();
  const project = useSidebarProjectGroups().find(
    (group) => !group.archived && !group.isScratch && group.projectKey === projectKey,
  );
  const member =
    project && env && root
      ? (project.memberProjects.find(
          (m) =>
            m.archivedAt == null &&
            !m.isScratch &&
            m.environmentId === env &&
            normPath(m.workspaceRoot) === normPath(root),
        ) ?? null)
      : null;
  const scoped = Boolean(env && root);
  return (
    <JeonGuBotRouteShell
      parentLink
      title={project ? (bot ? `${project.displayName} · ${bot}` : project.displayName) : projectKey}
      description={
        !project
          ? "This project key does not match an active workspace project."
          : scoped && !member
            ? "The pinned workspace checkout is not currently active in this project."
            : bot
              ? member
                ? `Direct specialist view for ${bot} in ${project.displayName} (${member.workspaceRoot}).`
                : `Direct specialist view for ${bot} in ${project.displayName}.`
              : `${project.displayName} bot workspace shell.`
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$projectKey")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { bot?: string | undefined; env?: string | undefined; root?: string | undefined } => {
    const [bot, env, root] = [
      parseScopeSearchParam(raw.bot),
      parseScopeSearchParam(raw.env),
      parseScopeSearchParam(raw.root),
    ];
    return { ...(bot ? { bot } : {}), ...(env ? { env } : {}), ...(root ? { root } : {}) };
  },
  component: BotProjectPage,
});
