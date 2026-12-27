import { hasBotsOn } from "@t3tools/client-runtime/bot-team";
import {
  botProjects,
  type BotProject,
  type TeamFiles,
} from "@t3tools/client-runtime/state/bot-team";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";

/** One constant, since the team atoms are cached per object. */
export const teamFiles: TeamFiles = {
  registry: appAtomRegistry,
  readFile: projectEnvironment.readFile,
  listEntries: projectEnvironment.listEntries,
  skipPictures: true,
};

/** The connected computers whose bots can be shown. */
export const botEnvironmentsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const presentations = [...get(environmentPresentations.presentationsAtom)];
  return new Set(presentations.flatMap(([id, computer]) => (hasBotsOn(computer) ? [id] : [])));
});

const readBotProjects = (get: Atom.AtomContext, environmentIds: ReadonlySet<EnvironmentId>) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return botProjects({
    projects: get(environmentProjects.projectsAtom),
    groups: get(projectGroupsAtom),
    environmentIds,
    environmentLabel: (id) => presentations.get(id)?.entry.target.label,
  });
};

/** Every project a bot can be in, whether or not it has any. */
export const botProjectsAtom = Atom.make((get) => readBotProjects(get, get(botEnvironmentsAtom)));

/** One computer's projects, connected or not. */
export const computerBotProjectsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => readBotProjects(get, new Set([environmentId]))),
);

/** Whether every computer in `botEnvironmentsAtom` has sent its projects. */
export const botProjectsLoadedAtom = Atom.make((get) =>
  [...get(botEnvironmentsAtom)].every((id) => get(environmentShell.hasSnapshotAtom(id))),
);

const mayStartOn = (id: EnvironmentId) => serverEnvironment.startWorkflowRun.permissionAtom(id);

export const canStartBotMissionAtom = Atom.make((get) =>
  [...get(botEnvironmentsAtom)].some((id) => get(mayStartOn(id))),
);

export const botMissionProjectsAtom = Atom.make((get) =>
  get(botProjectsAtom).filter(({ environmentId }) => get(mayStartOn(environmentId))),
);

export type BotMissionProject = BotProject;
