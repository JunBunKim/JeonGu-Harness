// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { parseScopeSearchParam } from "../components/jeongu/jeonguScopeRail.logic";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";

function BotProjectPage() {
  const { projectKey } = Route.useParams();
  const { bot } = Route.useSearch();
  const project = useSidebarProjectGroups().find(
    (group) => !group.archived && !group.isScratch && group.projectKey === projectKey,
  );
  return (
    <JeonGuBotRouteShell
      parentLink
      title={project ? (bot ? `${project.displayName} · ${bot}` : project.displayName) : projectKey}
      description={
        project
          ? bot
            ? `Direct specialist view for ${bot} in ${project.displayName}.`
            : `${project.displayName} bot workspace shell.`
          : "This project key does not match an active workspace project."
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$projectKey")({
  validateSearch: (raw: Record<string, unknown>): { bot?: string | undefined } => {
    const bot = parseScopeSearchParam(raw.bot);
    return bot ? { bot } : {};
  },
  component: BotProjectPage,
});
