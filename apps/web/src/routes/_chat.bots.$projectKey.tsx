// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { missingProjectNotice } from "../components/jeongu/jeonguBotsHome.logic";
import { parseScopeSearchParam } from "../components/jeongu/jeonguScopeRail.logic";
import { JeonGuSpecialistView } from "../components/jeongu/JeonGuSpecialistView";
import {
  parseProjectBotLens,
  type ProjectBotLens,
} from "../components/jeongu/jeonguTeamRoom.logic";
import { JeonGuTeamRoomView } from "../components/jeongu/JeonGuTeamRoomView";
import { useBotProjects } from "../components/jeongu/useBotProjects";
import { useBotComputers } from "../components/jeongu/useBotsEnabled";

function BotProjectPage() {
  const { projectKey } = Route.useParams();
  const { bot, env, root, lens, thread, run } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { groups, labels } = useBotProjects();
  const project = groups.find(
    (group) => !group.archived && !group.isScratch && group.projectKey === projectKey,
  );
  const label = labels.get(projectKey);
  const computers = useBotComputers();
  // The project can be known from one computer before the one this page names has answered.
  const waiting =
    env !== undefined &&
    computers.projects === "loading" &&
    !project?.memberProjects.some((m) => m.environmentId === env);
  if (!project || !label || waiting)
    return (
      <JeonGuBotRouteShell
        parentLink
        title={projectKey}
        description={
          missingProjectNotice(computers) ??
          "This project key does not match an active workspace project."
        }
      />
    );
  const live = project.memberProjects.filter((m) => m.archivedAt == null && !m.isScratch);
  const onCheckout = (member: { environmentId: string; workspaceRoot: string }) =>
    void navigate({
      search: (prev) => ({
        ...prev,
        env: member.environmentId,
        root: member.workspaceRoot,
        run: undefined,
        thread: undefined,
      }),
    });
  if (!bot)
    return (
      <JeonGuTeamRoomView
        key={project.projectKey}
        projectKey={project.projectKey}
        label={label}
        members={live}
        lens={lens ?? "room"}
        initialRun={run}
        onCheckout={onCheckout}
        onLens={(next, runId) =>
          void navigate({
            search: (prev) => ({
              ...prev,
              lens: next === "room" ? undefined : next,
              run: next === "needs-you" ? runId : undefined,
            }),
          })
        }
        initialEnv={env}
        initialRoot={root}
      />
    );
  return (
    <JeonGuSpecialistView
      key={JSON.stringify([project.projectKey, bot])}
      projectKey={project.projectKey}
      label={label}
      botId={bot}
      members={live}
      onCheckout={onCheckout}
      initialEnv={env}
      initialRoot={root}
      initialThread={thread}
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
    run?: string | undefined;
    thread?: string | undefined;
  } => {
    const [bot, env, root, thread] = [
      parseScopeSearchParam(raw.bot),
      parseScopeSearchParam(raw.env),
      parseScopeSearchParam(raw.root),
      parseScopeSearchParam(raw.thread),
    ];
    const lens = parseProjectBotLens(raw.lens);
    const run = parseScopeSearchParam(raw.run);
    return {
      ...(bot ? { bot } : {}),
      ...(env ? { env } : {}),
      ...(root ? { root } : {}),
      ...(lens !== "room" ? { lens } : {}),
      ...(run ? { run } : {}),
      ...(thread ? { thread } : {}),
    };
  },
  component: BotProjectPage,
});
