// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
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
import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { readUsableCheckout } from "./botCheckout";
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
    const active = resolveActiveScope(pathname, scope);
    if (active.kind === "project" && active.projectKey === projectKey) {
      void router.navigate({ to: "/bots" });
    }
  };
}

/**
 * The right-click menu of a Bot project. `checkout` is what the page is on, for the open project only.
 * Render `projectMenuDialog` once beside whatever opens the menu. `onNavigate` runs before an item
 * leaves the page, which closes the phone drawer.
 */
export function useJeonGuProjectContextMenu({
  onNavigate,
}: { readonly onNavigate?: () => void } = {}) {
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

  /** Whether the group can use the checkout right now, in the folder the menu was opened for. */
  const isUsable = (
    { projectKey }: SidebarProjectSnapshot,
    {
      environmentId,
      id,
      workspaceRoot,
    }: Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot">,
  ) =>
    readUsableCheckout(registry, scopeProjectRef(environmentId, id), workspaceRoot, projectKey) !==
    null;

  const resolvePlace = (group: SidebarProjectSnapshot, checkout: ActiveCheckout | undefined) => {
    const memberProjects = group.memberProjects.filter((member) => isUsable(group, member));
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [{ ...group, memberProjects }],
      preferredProjectRef: null,
    });
    const place = resolveMenuCheckout(
      checkout,
      entry ? readNewThreadProject(entry.targetProject) : null,
    );
    return place && isUsable(group, place) ? place : null;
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
    // The computer can disconnect, or the project go away or move, while the menu is open.
    switch (clicked.value) {
      case "new-thread":
        if (!place || !isUsable(group, place)) return;
        onNavigate?.();
        await newThread(scopeProjectRef(place.environmentId, place.id), {
          scope: group.projectKey,
        });
        return;
      case "copy-path":
        if (place && isUsable(group, place)) copyPathToClipboard(place.workspaceRoot);
        return;
      case "pin":
      case "unpin":
        setProjectGroupPinned(group, clicked.value === "pin");
        return;
      case "change-icon":
        setIconGroup(group);
        return;
      case "project-settings":
        onNavigate?.();
        void router.navigate({
          to: "/projects/$projectKey",
          params: { projectKey: group.projectKey },
        });
        return;
      case "hide":
        onNavigate?.();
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
