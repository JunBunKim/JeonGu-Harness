// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import * as E from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { ChevronRightIcon, LayoutGridIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { registerAdvanceToNextThread } from "../../advanceToNextThread";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useStableCallback } from "../../hooks/useStableCallback";
import * as KB from "../../keybindings";
import { cn } from "../../lib/utils";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import { readThreadShell } from "../../state/entities";
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import * as SL from "../Sidebar.logic";
import { SidebarTeams } from "../team/SidebarTeamSection";
import { Button } from "../ui/button";
import { SidebarFooter, SidebarHeader, useSidebar } from "../ui/sidebar";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import * as H from "./jeonguBotsHome.logic";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import {
  parseScopeSearchParam,
  resolveActiveScope,
  summarizeScopeRail,
  type ScopeRailProjectSource,
} from "./jeonguScopeRail.logic";
import { parseProjectBotLens } from "./jeonguTeamRoom.logic";
import { useActiveCheckout } from "./useActiveCheckout";
import { useBotProjects } from "./useBotProjects";
import { useBotComputers } from "./useBotsEnabled";

const ROW =
  "w-full cursor-pointer truncate rounded-md px-2 py-1 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
const SECTION_LABEL =
  "px-2 text-2xs font-semibold uppercase tracking-wide text-sidebar-muted-foreground";
const LENSES = [
  { lens: "room", title: "Team Room", icon: "#" },
  { lens: "needs-you", title: "Needs You", icon: "!" },
  { lens: "board", title: "Board", icon: <LayoutGridIcon className="size-3.5" /> },
] as const;

function ProjectLenses({
  project,
  checkout,
  envKey,
  close,
}: {
  readonly project: ScopeRailProjectSource;
  readonly checkout: ReturnType<typeof useActiveCheckout>;
  readonly envKey: string;
  readonly close: () => void;
}) {
  const { projectKey } = project;
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  const { status, member, search } = checkout;
  const counted = member ? { ...project, memberProjects: [member] } : project;
  const { needsYou, active } = summarizeScopeRail([counted], counts).projects[0]!;
  const showCounts = status !== "disconnected";
  const current = useLocation({
    select: ({ pathname, search }) => {
      const scope = resolveActiveScope(pathname, new Set());
      return scope.kind === "project" &&
        scope.projectKey === projectKey &&
        !parseScopeSearchParam(search.bot)
        ? parseProjectBotLens(search.lens)
        : null;
    },
  });
  return (
    <nav aria-label="Project views" className="flex flex-col gap-0.5">
      {LENSES.map(({ lens, title, icon }) => (
        <Link
          key={lens}
          to="/bots/$projectKey"
          params={{ projectKey }}
          search={lens === "room" ? search : { ...search, lens }}
          onClick={close}
          activeOptions={{ exact: true }}
          aria-current={current === lens ? "page" : undefined}
          className={cn(
            "flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground",
            current === lens
              ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border"
              : "hover:bg-sidebar-row-hover",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "grid size-5 shrink-0 place-items-center rounded-md font-bold",
              lens === "room"
                ? "bg-primary text-primary-foreground"
                : "border border-sidebar-border bg-secondary",
            )}
          >
            {icon}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {title}
            {lens === "room" && (
              <span className="block text-2xs font-normal text-sidebar-muted-foreground">
                1× router
              </span>
            )}
          </span>
          {showCounts && lens === "room" && (needsYou > 0 || active > 0) && (
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                needsYou > 0 ? "bg-warning" : "bg-success",
              )}
            />
          )}
          {showCounts && lens === "needs-you" && (
            <span
              className={cn(
                "rounded-full px-1.5 text-2xs font-semibold tabular-nums",
                needsYou > 0
                  ? "bg-warning/16 text-warning-foreground"
                  : "bg-secondary text-sidebar-muted-foreground",
              )}
            >
              {needsYou}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}

export function JeonGuProjectSidebar({ projectKey }: { readonly projectKey: string }) {
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const envIds = useWorkflowEnvironmentIds();
  const { isMobile, setOpenMobile } = useSidebar();
  const rt = resolveThreadRouteTarget(useParams({ strict: false }));
  const routeRef = rt?.kind === "server" ? rt.threadRef : null;
  const { groups, labels } = useBotProjects();
  const project = groups.find((g) => !g.archived && !g.isScratch && g.projectKey === projectKey);
  const checkout = useActiveCheckout(project);
  const missing = H.missingProjectNotice(useBotComputers()) ?? "Project not found.";
  const kb = useAtomValue(primaryServerKeybindingsAtom);
  const raw = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const del = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const [shelves, setShelves] = useState({ threads: true, sn: false, st: false });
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
        {missing}{" "}
        <Link to="/bots" onClick={close} className="text-sidebar-foreground underline">
          Back to All Bots
        </Link>
      </div>
    );
  const toggle = (k: keyof typeof shelves) => setShelves((s) => ({ ...s, [k]: !s[k] }));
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
  return (
    <>
      <SidebarHeader>
        <div className="px-1">
          <div
            className={cn(
              "flex items-center justify-between gap-2",
              !isMobile && "pl-(--workspace-titlebar-content-left)",
            )}
          >
            <span className="truncate text-sm font-semibold text-sidebar-foreground">
              {project.displayName}
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={close}
              render={
                <Link to="/bots/setup" search={{ project: projectKey, ...checkout.search }} />
              }
            >
              + Bot
            </Button>
          </div>
          <JeonGuProjectPlace place={labels.get(projectKey)?.place} />
        </div>
        <ProjectLenses
          project={project}
          checkout={checkout}
          envKey={JSON.stringify(envIds.toSorted())}
          close={close}
        />
      </SidebarHeader>
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-clip [overflow-anchor:none] group-data-[collapsible=icon]:overflow-hidden"
        data-sidebar="content"
        data-slot="sidebar-content"
      >
        <div className="flex flex-col gap-3 px-2 pb-2">
          <section className="group/bots flex flex-wrap items-center gap-1 [counter-reset:bots]">
            <h3 className={cn(SECTION_LABEL, "pr-0")}>Bots</h3>
            {checkout.member ? (
              <>
                <ul
                  aria-label="Bots"
                  className="order-last flex w-full flex-col gap-0.5 [&>[data-team-bot]]:[counter-increment:bots]"
                >
                  <SidebarTeams
                    projectKey={projectKey}
                    project={checkout.member}
                    workflowEnvironmentIds={envIds}
                    onNavigate={close}
                    hideSectionHeader
                    onOpenPendingRun={(env, run, root) => {
                      close();
                      void navigate({
                        to: "/bots/$projectKey",
                        params: { projectKey },
                        search: { lens: "needs-you", run, env, root },
                      });
                    }}
                  />
                </ul>
                <span
                  aria-hidden
                  className="text-2xs font-semibold tabular-nums text-sidebar-muted-foreground group-has-data-team-unknown/bots:hidden"
                >
                  (<span className="before:content-[counter(bots)]" />)
                </span>
              </>
            ) : (
              <p className="w-full px-2 text-xs text-sidebar-muted-foreground">
                {checkout.status === "choose"
                  ? "Choose a computer to see its bots"
                  : "This checkout is disconnected."}
              </p>
            )}
          </section>
          <section aria-label="Code Threads">
            <button
              type="button"
              aria-expanded={shelves.threads}
              onClick={() => toggle("threads")}
              className={cn(
                SECTION_LABEL,
                "group flex w-full cursor-pointer items-center justify-between rounded-md py-1 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )}
            >
              Code Threads
              <ChevronRightIcon className="size-3.5 group-aria-expanded:rotate-90" />
            </button>
            {shelves.threads && (
              <>
                {part.active.length ? (
                  rows(part.active)
                ) : (
                  <p className="px-2 text-xs text-sidebar-muted-foreground">No active threads.</p>
                )}
                {shelf("Snoozed", part.snoozed, "sn")}
                {shelf("Settled", part.settled, "st")}
              </>
            )}
          </section>
        </div>
      </div>
      <SidebarFooter>
        <p className="border-t border-sidebar-border px-2 pt-2 text-2xs text-sidebar-muted-foreground">
          Click ☆ to pin in Quick DMs
        </p>
      </SidebarFooter>
    </>
  );
}
