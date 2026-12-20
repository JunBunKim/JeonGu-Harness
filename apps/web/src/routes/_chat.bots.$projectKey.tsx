// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";

function BotProjectPage() {
  const { projectKey } = Route.useParams();
  const project = useSidebarProjectGroups().find((group) => group.projectKey === projectKey);
  return (
    <JeonGuBotRouteShell
      parentLink
      title={project?.displayName ?? projectKey}
      description={
        project
          ? `${project.displayName} bot workspace shell.`
          : "This project key does not match an active workspace project."
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$projectKey")({ component: BotProjectPage });
