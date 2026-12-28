import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { lazy, type MouseEvent, Suspense, useState } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjectGroupUpdate, useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { persistClientSettingsUpdate } from "../../hooks/useSettings";
import { readNewThreadProject } from "../../lib/newThreadProject";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  buildSidebarProjectPickerEntries,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { readProject } from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { chooseProject, readChosenProject } from "./projectScope";

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

/** Shows or hides a project on the bar. Hiding the open one goes back to every thread. */
export function useSetBotRailProjectHidden() {
  const router = useRouter();
  return (projectKey: string, hidden: boolean) => {
    void persistClientSettingsUpdate((s) => {
      const others = s.botRailHiddenProjectKeys.filter((key) => key !== projectKey);
      return { ...s, botRailHiddenProjectKeys: hidden ? [...others, projectKey] : others };
    }).catch(() => undefined);
    if (hidden && readChosenProject(router) === projectKey) chooseProject(router, undefined);
  };
}

/** Whether a thread can start in the project's folder right now: connected, and not moved since. */
function isPlaceReady({ environmentId, id, workspaceRoot }: EnvironmentProject): boolean {
  const project = readProject(scopeProjectRef(environmentId, id));
  return (
    project !== null &&
    project.archivedAt == null &&
    project.workspaceRoot === workspaceRoot &&
    appAtomRegistry
      .get(environmentSummaries.connectedEnvironmentIdsAtom)
      .includes(project.environmentId)
  );
}

function resolvePlace(group: SidebarProjectSnapshot): EnvironmentProject | null {
  const memberProjects = group.memberProjects.filter(isPlaceReady);
  const [entry] = buildSidebarProjectPickerEntries({
    groups: [{ ...group, memberProjects }],
    preferredProjectRef: null,
  });
  const place = entry && readNewThreadProject(entry.targetProject);
  return place && isPlaceReady(place) ? place : null;
}

/**
 * The right-click menu of a project on the bar. Render `projectMenuDialog` once beside whatever
 * opens the menu.
 */
export function useJeonGuProjectContextMenu() {
  const gt = useGT();
  const router = useRouter();
  const newThread = useNewThreadHandler();
  const setHidden = useSetBotRailProjectHidden();
  const { canPinProjectGroup, setProjectGroupPinned } = useProjectPin();
  const { updateProjectGroup } = useProjectGroupUpdate();
  const [iconGroup, setIconGroup] = useState<SidebarProjectSnapshot | null>(null);
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy path`,
          description: error.message,
        }),
      );
    },
  });

  const openProjectMenu = async (event: MouseEvent, group: SidebarProjectSnapshot) => {
    event.preventDefault();
    event.stopPropagation();
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const api = readLocalApi();
    if (!api) return;
    const place = resolvePlace(group);
    const canEdit = group.memberProjects.every((m) =>
      readEnvironmentScope(m.environmentId, AuthOrchestrationOperateScope),
    );
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "new-thread", label: gt`New thread`, disabled: !place },
          { id: "copy-path", label: gt`Copy path`, disabled: !place },
          ...(canPinProjectGroup(group)
            ? [
                group.pinned
                  ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                  : { id: "pin", label: gt`Pin project`, icon: "pin" },
              ]
            : []),
          { id: "change-icon", label: gt`Change icon…`, disabled: !canEdit },
          { id: "project-settings", label: gt`Project settings`, icon: "settings" },
          { id: "hide", label: gt`Hide from project bar`, separatorBefore: true },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    // The computer can disconnect, or the project go away or move, while the menu is open.
    switch (clicked.value) {
      case "new-thread":
        if (!place || !isPlaceReady(place)) return;
        await newThread(scopeProjectRef(place.environmentId, place.id), { choose: true });
        return;
      case "copy-path":
        if (place && isPlaceReady(place)) copyPathToClipboard(place.workspaceRoot);
        return;
      case "pin":
      case "unpin":
        setProjectGroupPinned(group, clicked.value === "pin");
        return;
      case "change-icon":
        setIconGroup(group);
        return;
      case "project-settings":
        void router.navigate({
          to: "/projects/$projectKey",
          params: { projectKey: group.projectKey },
        });
        return;
      case "hide":
        setHidden(group.projectKey, true);
        return;
    }
  };

  const projectMenuDialog = iconGroup ? (
    <Suspense fallback={null}>
      <ProjectIconPickerDialog
        current={iconGroup.projectIcon ?? null}
        projectName={iconGroup.title}
        open
        onOpenChange={(open) => {
          if (!open) setIconGroup(null);
        }}
        onSelect={(projectIcon: ProjectIconOverride) =>
          void updateProjectGroup(
            iconGroup.memberProjects,
            { faviconPath: null, projectIcon },
            gt`Failed to update project icon`,
          )
        }
      />
    </Suspense>
  ) : null;

  return { openProjectMenu, projectMenuDialog };
}
