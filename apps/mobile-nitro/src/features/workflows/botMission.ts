import { describeCheckout, labelledProjects } from "@t3tools/client-runtime/state/project-grouping";
import { roomDraftKey } from "@t3tools/client-runtime/state/jeongu-drafts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/environments.ts";
import { projectGroupsAtom } from "../../state/projects.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";

/** The connected computers with Bots on where this person may start a mission. */
const botEnvironmentsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const ids = [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, { connection, serverConfig }]) =>
      connection.phase === "connected" && serverConfig?.settings.botsEnabled === true
        ? [environmentId]
        : [],
  );
  return new Set(ids.filter((id) => get(serverEnvironment.startWorkflowRun.permissionAtom(id))));
});

export const canStartBotMissionAtom = Atom.map(botEnvironmentsAtom, (ids) => ids.size > 0);

export const botMissionProjectsAtom = Atom.make((get) => {
  const environments = get(botEnvironmentsAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label;
  const known = labelledProjects(get(projectGroupsAtom), labelOf);
  return get(environmentProjects.projectsAtom)
    .filter(
      (project) =>
        environments.has(project.environmentId) && !project.isScratch && project.archivedAt == null,
    )
    .map(({ environmentId, id: projectId, workspaceRoot, title }) => ({
      key: roomDraftKey({ environmentId, projectId, workspaceRoot }),
      environmentId,
      projectId,
      title,
      label: describeCheckout(known, environmentId, workspaceRoot, labelOf(environmentId)),
    }))
    .toSorted((left, right) => left.label.localeCompare(right.label));
});

export type BotMissionProject = Atom.Type<typeof botMissionProjectsAtom>[number];
