// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { HashIcon } from "lucide-react";
import { useEffect } from "react";
import { registerAdvanceToNextThread } from "../../advanceToNextThread";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useStableCallback } from "../../hooks/useStableCallback";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectTeamSection } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarContent, SidebarHeader, useSidebar } from "../ui/sidebar";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { selectProjectCodeThreads } from "./jeonguBotsHome.logic";

export function JeonGuProjectSidebar({ projectKey }: { readonly projectKey: string }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const project = useSidebarProjectGroups().find(
    (g) => !g.archived && !g.isScratch && g.projectKey === projectKey,
  );
  const workflowEnvIds = useWorkflowEnvironmentIds();
  const rawThreads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const delegated = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const closeMobile = () => isMobile && setOpenMobile(false);
  const openThread = (ref: ScopedThreadRef) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      search: { scope: projectKey },
    });
  const codeThreads = project
    ? selectProjectCodeThreads(rawThreads, project.memberProjectRefs, delegated)
    : [];
  const planNext = useStableCallback((ref: ScopedThreadRef) => {
    const idx = codeThreads.findIndex(
      (t) => t.environmentId === ref.environmentId && t.id === ref.threadId,
    );
    const next = idx >= 0 ? codeThreads[idx + 1] : undefined;
    return next ? () => openThread(scopeThreadRef(next.environmentId, next.id)) : () => {};
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this project sidebar's displayed thread order in advanceToNextThread
  useEffect(() => registerAdvanceToNextThread(planNext), [planNext]);

  if (!project)
    return (
      <div className="flex flex-1 flex-col gap-2 p-3 text-xs text-sidebar-muted-foreground">
        <p>Project not found in active workspaces.</p>
        <Link to="/bots" onClick={closeMobile} className="text-sidebar-foreground underline">
          Back to All Bots
        </Link>
      </div>
    );
  return (
    <>
      <SidebarHeader>
        <div className="flex flex-col gap-1 border-b border-sidebar-border px-1 pb-2">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-semibold text-sidebar-foreground">
              {project.displayName}
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={closeMobile}
              render={<Link to="/bots/setup" />}
            >
              Edit
            </Button>
          </div>
          <Link
            to="/bots/$projectKey"
            params={{ projectKey }}
            onClick={closeMobile}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground hover:bg-sidebar-row-hover"
          >
            <HashIcon className="size-3.5 shrink-0" />
            Team Room
          </Link>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-2">
            <ul aria-label="Bot Team" className="flex flex-col gap-0.5">
              <ProjectTeamSection
                projectKey={projectKey}
                projects={project.memberProjects}
                workflowEnvironmentIds={workflowEnvIds}
                onNavigate={closeMobile}
              />
            </ul>
            <section aria-label="Code Threads">
              <div className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
                Code Threads
              </div>
              <ul className="flex flex-col gap-0.5">
                {codeThreads.length === 0 ? (
                  <li className="px-2 text-xs text-sidebar-muted-foreground">No active threads.</li>
                ) : (
                  codeThreads.map((t) => (
                    <li key={`${t.environmentId}:${t.id}`}>
                      <button
                        type="button"
                        onClick={() => (
                          closeMobile(),
                          openThread(scopeThreadRef(t.environmentId, t.id))
                        )}
                        className="w-full cursor-pointer truncate rounded-md px-2 py-1 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        {t.title}
                      </button>
                    </li>
                  ))
                )}
              </ul>
            </section>
          </div>
        </ScrollArea>
      </SidebarContent>
    </>
  );
}
