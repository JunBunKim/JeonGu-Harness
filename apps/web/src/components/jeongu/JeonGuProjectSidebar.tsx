// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import * as Env from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { HashIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { registerAdvanceToNextThread } from "../../advanceToNextThread";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useStableCallback } from "../../hooks/useStableCallback";
import * as KB from "../../keybindings";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import { readThreadShell } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import { resolveAdjacentThreadId, threadShortcutContext } from "../Sidebar.logic";
import { SidebarTeams } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { SidebarContent, SidebarHeader, useSidebar } from "../ui/sidebar";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { planProjectNextThread, selectProjectCodeThreads } from "./jeonguBotsHome.logic";

const ROW =
  "w-full cursor-pointer truncate rounded-md px-2 py-1 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
const ROOM =
  "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground hover:bg-sidebar-row-hover";
const EMPTY = <li className="px-2 text-xs text-sidebar-muted-foreground">No active threads.</li>;

export function JeonGuProjectSidebar({ projectKey }: { readonly projectKey: string }) {
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const envIds = useWorkflowEnvironmentIds();
  const { isMobile, setOpenMobile } = useSidebar();
  const rt = resolveThreadRouteTarget(useParams({ strict: false }));
  const routeRef = rt?.kind === "server" ? rt.threadRef : null;
  const project = useSidebarProjectGroups().find(
    (g) => !g.archived && !g.isScratch && g.projectKey === projectKey,
  );
  const kb = useAtomValue(primaryServerKeybindingsAtom);
  const raw = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const del = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const close = () => isMobile && setOpenMobile(false);
  const refOf = (t: (typeof raw)[number]) => Env.scopeThreadRef(t.environmentId, t.id);
  const open = (ref: ScopedThreadRef) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      search: { scope: projectKey },
    });
  const { active: threads, snoozed } = project
    ? selectProjectCodeThreads(raw, project.memberProjectRefs, del)
    : { active: [], snoozed: [] };
  const nav = showSnoozed ? [...threads, ...snoozed] : threads;
  const planNext = useStableCallback((ref: ScopedThreadRef) => {
    const cands = planProjectNextThread(threads, ref).map(refOf);
    if (!cands.length) return null;
    const cur = readThreadShell(ref);
    return () => {
      const now = new Date().toISOString();
      const next = cands.find((c) => {
        const s = readThreadShell(c);
        return s !== null && s.settledOverride !== "settled" && !effectiveSnoozed(s, { now });
      });
      if (next) open(next);
      else if (cur) void newThread(Env.scopeProjectRef(cur.environmentId, cur.projectId));
    };
  });
  const onKey = useStableCallback((ev: KeyboardEvent, cap: boolean) => {
    if (ev.defaultPrevented || ev.repeat || isCommandPaletteOpen() || isModelPickerOpen()) return;
    if (isInsideKeybindingCapture(ev.target) || blockConfirmationShortcut(ev)) return;
    const fn = cap ? KB.threadTraversalDirectionFromCommand : KB.threadJumpIndexFromCommand;
    const cmd = KB.resolveShortcutCommand(ev, kb, {
      platform: navigator.platform,
      matchCommand: (c) => fn(c) !== null,
      readContext: () => threadShortcutContext(routeRef),
    });
    const dir = cap ? KB.threadTraversalDirectionFromCommand(cmd) : null;
    const jump = cap ? null : KB.threadJumpIndexFromCommand(cmd ?? "");
    if (dir === null && jump === null) return;
    const keys = nav.map((t) => Env.scopedThreadKey(refOf(t)));
    const cur = routeRef ? Env.scopedThreadKey(routeRef) : null;
    const key =
      dir !== null
        ? resolveAdjacentThreadId({ threadIds: keys, currentThreadId: cur, direction: dir })
        : (keys[jump!] ?? null);
    const target = key ? nav[keys.indexOf(key)] : undefined;
    if (!target) return;
    ev.preventDefault();
    ev.stopPropagation();
    open(refOf(target));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers project thread order in advanceToNextThread and window keydown shortcuts
  useEffect(() => {
    const off = registerAdvanceToNextThread(planNext);
    const cap = (e: KeyboardEvent) => onKey(e, true);
    const bub = (e: KeyboardEvent) => onKey(e, false);
    window.addEventListener("keydown", cap, true);
    window.addEventListener("keydown", bub);
    return () => {
      off();
      window.removeEventListener("keydown", cap, true);
      window.removeEventListener("keydown", bub);
    };
  }, [planNext, onKey]);
  if (!project)
    return (
      <div className="flex flex-1 flex-col gap-2 p-3 text-xs text-sidebar-muted-foreground">
        Project not found.{" "}
        <Link to="/bots" onClick={close} className="text-sidebar-foreground underline">
          Back to All Bots
        </Link>
      </div>
    );
  const rows = (list: typeof threads) =>
    list.map((t) => (
      <li key={`${t.environmentId}:${t.id}`}>
        <button type="button" className={ROW} onClick={() => (close(), open(refOf(t)))}>
          {t.title}
        </button>
      </li>
    ));
  const inset = isMobile ? undefined : { paddingLeft: "var(--workspace-titlebar-content-left)" };
  return (
    <>
      <SidebarHeader>
        <div className="flex flex-col gap-1 border-b border-sidebar-border px-1 pb-2">
          <div className="flex items-center justify-between gap-2" style={inset}>
            <span className="truncate text-sm font-semibold text-sidebar-foreground">
              {project.displayName}
            </span>
            <Button size="xs" variant="ghost" onClick={close} render={<Link to="/bots/setup" />}>
              Edit
            </Button>
          </div>
          <Link to="/bots/$projectKey" params={{ projectKey }} onClick={close} className={ROOM}>
            <HashIcon className="size-3.5 shrink-0" />
            Team Room
          </Link>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <div className="flex flex-col gap-3 p-2">
          <ul aria-label="Bot Team" className="flex flex-col gap-0.5">
            <SidebarTeams
              projectKey={projectKey}
              projects={project.memberProjects}
              workflowEnvironmentIds={envIds}
              onNavigate={close}
            />
          </ul>
          <section aria-label="Code Threads">
            <div className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground">
              Code Threads
            </div>
            <ul className="flex flex-col gap-0.5">{threads.length ? rows(threads) : EMPTY}</ul>
            {snoozed.length > 0 && (
              <>
                <button
                  type="button"
                  aria-expanded={showSnoozed}
                  onClick={() => setShowSnoozed((v) => !v)}
                  className={`mt-2 ${ROW}`}
                >
                  Snoozed ({snoozed.length})
                </button>
                {showSnoozed && <ul className="flex flex-col gap-0.5">{rows(snoozed)}</ul>}
              </>
            )}
          </section>
        </div>
      </SidebarContent>
    </>
  );
}
