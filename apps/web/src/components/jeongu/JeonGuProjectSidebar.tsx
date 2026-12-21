// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import * as E from "@t3tools/client-runtime/environment";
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
import * as SL from "../Sidebar.logic";
import { SidebarTeams } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { SidebarHeader, useSidebar } from "../ui/sidebar";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import * as H from "./jeonguBotsHome.logic";
const ROW =
  "w-full cursor-pointer truncate rounded-md px-2 py-1 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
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
  const [shelves, setShelves] = useState({ sn: false, st: false });
  const now = new Date(SL.useSnoozeWakeClock(raw)).toISOString();
  const close = () => isMobile && setOpenMobile(false);
  const refOf = (t: (typeof raw)[number]) => E.scopeThreadRef(t.environmentId, t.id);
  const open = (ref: ScopedThreadRef) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      search: { scope: projectKey },
    });
  const part = project
    ? H.selectProjectCodeThreads(raw, project.memberProjectRefs, del, now)
    : { active: [], snoozed: [], settled: [] };
  const nav = part.active.concat(shelves.sn ? part.snoozed : [], shelves.st ? part.settled : []);
  const planNext = useStableCallback((ref: ScopedThreadRef) => {
    const cands = H.planProjectNextThread(part.active, ref, now).map(refOf);
    if (!cands.length) return null;
    const cur = readThreadShell(ref);
    return () => {
      const t = new Date().toISOString();
      const next = cands.find((c) => {
        const s = readThreadShell(c);
        return s !== null && !H.isThreadParked(s, t);
      });
      if (next) open(next);
      else if (cur) void newThread(E.scopeProjectRef(cur.environmentId, cur.projectId));
    };
  });
  const onKey = useStableCallback((ev: KeyboardEvent, cap: boolean) => {
    if (ev.defaultPrevented || ev.repeat || isCommandPaletteOpen() || isModelPickerOpen()) return;
    if (isInsideKeybindingCapture(ev.target)) return;
    const fn = cap ? KB.threadTraversalDirectionFromCommand : KB.threadJumpIndexFromCommand;
    const v = fn(
      KB.resolveShortcutCommand(ev, kb, {
        platform: navigator.platform,
        matchCommand: (c: string) => fn(c) !== null,
        readContext: () => SL.threadShortcutContext(routeRef),
      }) ?? "",
    );
    if (v === null || blockConfirmationShortcut(ev)) return;
    const keys = nav.map((t) => E.scopedThreadKey(refOf(t)));
    const cur = routeRef ? E.scopedThreadKey(routeRef) : null;
    const key =
      typeof v === "string"
        ? SL.resolveAdjacentThreadId({ threadIds: keys, currentThreadId: cur, direction: v })
        : (keys[v] ?? null);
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
      <div className="p-3 text-xs text-sidebar-muted-foreground">
        Project not found.{" "}
        <Link to="/bots" onClick={close} className="text-sidebar-foreground underline">
          Back to All Bots
        </Link>
      </div>
    );
  const toggle = (k: "sn" | "st") => setShelves((s) => ({ ...s, [k]: !s[k] }));
  const rows = (xs: typeof part.active) => (
    <ul className="flex flex-col gap-0.5">
      {xs.map((t) => (
        <li key={`${t.environmentId}:${t.id}`}>
          <button type="button" className={ROW} onClick={() => (close(), open(refOf(t)))}>
            {t.title}
          </button>
        </li>
      ))}
    </ul>
  );
  const shelf = (lbl: string, xs: typeof part.active, k: "sn" | "st") =>
    xs.length > 0 && (
      <>
        <button
          type="button"
          aria-expanded={shelves[k]}
          onClick={() => toggle(k)}
          className={`mt-2 ${ROW}`}
        >
          {lbl} ({xs.length})
        </button>
        {shelves[k] && rows(xs)}
      </>
    );
  const hdrInset = isMobile ? undefined : { paddingLeft: "var(--workspace-titlebar-content-left)" };
  const activeMember = project.memberProjects.find((m) => m.archivedAt == null && !m.isScratch);
  const search = activeMember
    ? { project: projectKey, env: activeMember.environmentId, root: activeMember.workspaceRoot }
    : { project: projectKey };
  return (
    <>
      <SidebarHeader>
        <div className="flex flex-col gap-1 border-b border-sidebar-border px-1 pb-2">
          <div className="flex items-center justify-between gap-2" style={hdrInset}>
            <span className="truncate text-sm font-semibold text-sidebar-foreground">
              {project.displayName}
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={close}
              render={<Link to="/bots/setup" search={search} />}
            >
              Edit
            </Button>
          </div>
          <Link
            to="/bots/$projectKey"
            params={{ projectKey }}
            onClick={close}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground hover:bg-sidebar-row-hover"
          >
            <HashIcon className="size-3.5 shrink-0" />
            Team Room
          </Link>
        </div>
      </SidebarHeader>
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-clip [overflow-anchor:none] group-data-[collapsible=icon]:overflow-hidden"
        data-sidebar="content"
        data-slot="sidebar-content"
      >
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
            {part.active.length ? (
              rows(part.active)
            ) : (
              <p className="px-2 text-xs text-sidebar-muted-foreground">No active threads.</p>
            )}
            {shelf("Snoozed", part.snoozed, "sn")}
            {shelf("Settled", part.settled, "st")}
          </section>
        </div>
      </div>
    </>
  );
}
