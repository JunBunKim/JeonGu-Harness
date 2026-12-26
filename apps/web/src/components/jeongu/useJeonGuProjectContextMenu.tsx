// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { useRouter } from "@tanstack/react-router";
import { lazy, type MouseEvent, Suspense, useContext, useState } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjectGroupUpdate, useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { persistClientSettingsUpdate } from "../../hooks/useSettings";
import { readNewThreadProject } from "../../lib/newThreadProject";
import { readLocalApi } from "../../localApi";
import {
  buildSidebarProjectPickerEntries,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  parseScopeSearchParam,
  resolveActiveScope,
  resolveMenuCheckout,
} from "./jeonguScopeRail.logic";
import type { useActiveCheckout } from "./useActiveCheckout";

type ActiveCheckout = Pick<ReturnType<typeof useActiveCheckout>, "member">;

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

/** Shows or hides a project on the Bot rail, and leaves its page when the open project is hidden. */
export function useSetBotRailProjectHidden() {
  const router = useRouter();
  return (projectKey: string, hidden: boolean) => {
    void persistClientSettingsUpdate((s) => {
      const others = s.botRailHiddenProjectKeys.filter((key) => key !== projectKey);
      return { ...s, botRailHiddenProjectKeys: hidden ? [...others, projectKey] : others };
    }).catch(() => undefined);
    if (!hidden) return;
    const { pathname, search } = router.state.location;
    const scope = parseScopeSearchParam((search as Record<string, unknown>).scope);
    const active = resolveActiveScope(pathname, new Set(), scope);
    if (active.kind === "project" && active.projectKey === projectKey) {
      void router.navigate({ to: "/bots" });
    }
  };
}

/**
 * The right-click menu of a Bot project. `checkout` is what the page is on, for the open project only.
 * Render `projectMenuDialog` once beside whatever opens the menu.
 */
export function useJeonGuProjectContextMenu() {
  const router = useRouter();
  const registry = useContext(RegistryContext);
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
          title: "Failed to copy path",
          description: error.message,
        }),
      );
    },
  });

  /** Whether the checkout can be used right now: connected, and not removed, archived or scratch. */
  const isUsable = ({ environmentId, projectId }: ScopedProjectRef) =>
    registry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId) &&
    registry
      .get(environmentProjects.projectsAtom)
      .some(
        (p) =>
          p.environmentId === environmentId &&
          p.id === projectId &&
          p.archivedAt == null &&
          !p.isScratch,
      );

  const resolvePlace = (group: SidebarProjectSnapshot, checkout: ActiveCheckout | undefined) => {
    const memberProjects = group.memberProjects.filter((m) =>
      isUsable(scopeProjectRef(m.environmentId, m.id)),
    );
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [{ ...group, memberProjects }],
      preferredProjectRef: null,
    });
    return resolveMenuCheckout(checkout, entry ? readNewThreadProject(entry.targetProject) : null);
  };

  const startThread = async (group: SidebarProjectSnapshot, ref: ScopedProjectRef) => {
    const opened = await newThread(ref);
    if (!opened) return;
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId: opened.draftId },
      search: { scope: group.projectKey },
      replace: true,
    });
  };

  const openProjectMenu = async (
    event: MouseEvent,
    group: SidebarProjectSnapshot,
    checkout?: ActiveCheckout,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const api = readLocalApi();
    if (!api) return;
    const place = resolvePlace(group, checkout);
    const placeRef = place && scopeProjectRef(place.environmentId, place.id);
    const canEdit = group.memberProjects.every((m) =>
      readEnvironmentScope(m.environmentId, AuthOrchestrationOperateScope),
    );
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "new-thread", label: "New thread", disabled: !place },
          { id: "copy-path", label: "Copy path", disabled: !place },
          ...(canPinProjectGroup(group)
            ? [
                group.pinned
                  ? { id: "unpin", label: "Unpin project", icon: "pin-off" }
                  : { id: "pin", label: "Pin project", icon: "pin" },
              ]
            : []),
          { id: "change-icon", label: "Change icon…", disabled: !canEdit },
          { id: "project-settings", label: "Project settings", icon: "settings" },
          { id: "hide", label: "Hide from Bot rail", separatorBefore: true },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    // The computer can disconnect, or the project go away, while the menu is open.
    switch (clicked.value) {
      case "new-thread":
        if (placeRef && isUsable(placeRef)) await startThread(group, placeRef);
        return;
      case "copy-path":
        if (place && placeRef && isUsable(placeRef)) copyPathToClipboard(place.workspaceRoot);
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
            "Failed to update project icon",
          )
        }
      />
    </Suspense>
  ) : null;

  return { openProjectMenu, projectMenuDialog };
}
