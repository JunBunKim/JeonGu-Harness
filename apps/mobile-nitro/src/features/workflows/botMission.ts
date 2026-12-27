import { hasBotsOn } from "@t3tools/client-runtime/bot-team";
import { botProjects, type BotProject } from "@t3tools/client-runtime/state/bot-team";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/environments.ts";
import { projectGroupsAtom } from "../../state/projects.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";

/** The connected computers whose bots can be shown. */
export const botEnvironmentsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const presentations = [...get(environmentPresentations.presentationsAtom)];
  return new Set(presentations.flatMap(([id, computer]) => (hasBotsOn(computer) ? [id] : [])));
});

/** Every project a bot can be in, whether or not it has any. */
export const botProjectsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return botProjects({
    projects: get(environmentProjects.projectsAtom),
    groups: get(projectGroupsAtom),
    environmentIds: get(botEnvironmentsAtom),
    environmentLabel: (id) => presentations.get(id)?.entry.target.label,
  });
});

const mayStartOn = (id: EnvironmentId) => serverEnvironment.startWorkflowRun.permissionAtom(id);

export const canStartBotMissionAtom = Atom.make((get) =>
  [...get(botEnvironmentsAtom)].some((id) => get(mayStartOn(id))),
);

export const botMissionProjectsAtom = Atom.make((get) =>
  get(botProjectsAtom).filter(({ environmentId }) => get(mayStartOn(environmentId))),
);

export type BotMissionProject = BotProject;
