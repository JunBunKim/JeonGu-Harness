// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { Link, useLocation, useMatch, useNavigate, useRouter } from "@tanstack/react-router";
import { BotIcon, Code2Icon, PlusIcon, SettingsIcon } from "lucide-react";
import { cloneElement, type ReactElement, type ReactNode, useContext, useState } from "react";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { cn } from "../../lib/utils";
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../../threadRoutes";
import { openableThreadKeys } from "../recentThreads/recentThreadVisits.logic";
import { readThreadVisits } from "../recentThreads/recentThreadVisitsStore";
import { useProjectTeam } from "../team/useProjectTeams";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import {
  type ActiveScope,
  parseScopeSearchParam,
  projectTileMonogram,
  resolveActiveScope,
  scopeAccent,
  summarizeScopeRail,
} from "./jeonguScopeRail.logic";
import { useActiveCheckout } from "./useActiveCheckout";
import { useBotProjects } from "./useBotProjects";
import { useBotsEnabled } from "./useBotsEnabled";

type Attention = { readonly needsYou: number; readonly active: number };
const pipLabel = (base: string, { needsYou, active }: Attention) =>
  needsYou > 0 ? `${base} · ${needsYou} waiting` : active > 0 ? `${base} · ${active} active` : base;

function ScopePip({ needsYou, active }: Attention) {
  if (needsYou <= 0 && active <= 0) return null;
  return (
    <span
      aria-hidden="true"
      data-scope-pip={needsYou > 0 ? "needs-you" : "active"}
      className={cn(
        "pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-sidebar",
        needsYou > 0 ? "bg-warning" : "bg-info",
      )}
    />
  );
}

/** Always the normal code view while bots are off, whatever `/bots` or `?scope=` the address has. */
export function useActiveScope(): ActiveScope {
  const botsOn = useBotsEnabled();
  const pathname = useLocation({ select: (l) => l.pathname });
  const searchScope = useLocation({
    select: (l) => parseScopeSearchParam((l.search as Record<string, unknown>).scope),
  });
  const validKeys = new Set(
    useSidebarProjectGroups().flatMap((g) => (g.archived || g.isScratch ? [] : [g.projectKey])),
  );
  return botsOn ? resolveActiveScope(pathname, validKeys, searchScope) : { kind: "code" };
}

export function useScopeSummary() {
  const { groups, labels } = useBotProjects();
  const envKey = JSON.stringify([...useWorkflowEnvironmentIds()].toSorted());
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  return { groups, labels, ...summarizeScopeRail(groups, counts, labels) };
}

function useRailModel() {
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const pathname = useLocation({ select: (l) => l.pathname });
  const searchScope = useLocation({
    select: (l) => parseScopeSearchParam((l.search as Record<string, unknown>).scope),
  });
  const { allAttention, projects, groups } = useScopeSummary();
  const activeScope = resolveActiveScope(
    pathname,
    new Set(projects.map((p) => p.projectKey)),
    searchScope,
  );
  const goToClassicCode = () => {
    const ref = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
    if (ref) {
      if (searchScope !== undefined)
        void navigate({ to: "/$environmentId/$threadId", params: ref, search: {}, replace: true });
      return;
    }
    const open = openableThreadKeys(registry.get(environmentThreadShells.visibleThreadShellsAtom));
    const recent = readThreadVisits().find((key) => open.has(key));
    const last = activeScope.kind !== "code" && recent ? parseScopedThreadKey(recent) : null;
    if (last) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(last) });
    } else void navigate({ to: "/" });
  };
  return { activeScope, allAttention, goToClassicCode, projects, groups };
}

function RailItem({
  active,
  itemKey,
  label,
  render,
  onClick,
  expanded,
  children,
}: {
  readonly active: boolean;
  readonly itemKey: string;
  readonly label: string;
  readonly render?: ReactElement<Record<string, unknown>>;
  readonly onClick?: () => void;
  readonly expanded?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const btn = cloneElement(render ?? <button type="button" onClick={onClick} />, {
    "aria-current": active ? "page" : undefined,
    "aria-label": label,
    "data-active": active ? "true" : "false",
    "data-scope-rail-item": itemKey,
    className: cn(
      "relative grid shrink-0 cursor-pointer place-items-center text-xs font-semibold [&>svg]:size-4",
      expanded
        ? "h-5 w-[26px] rounded-md hover:bg-secondary"
        : "size-[34px] rounded-(--tile-radius) border border-sidebar-border bg-secondary/70 hover:rounded-(--tile-active-radius) hover:border-ring",
      active &&
        !expanded &&
        "rounded-(--tile-active-radius) border-primary bg-accent text-accent-foreground",
    ),
  });
  return (
    <SharedTooltipTrigger label={label} side="right" render={btn}>
      {active && (
        <span className="absolute -left-[7px] top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-primary" />
      )}
      {children}
    </SharedTooltipTrigger>
  );
}

type Project = ReturnType<typeof summarizeScopeRail>["projects"][number];
type Member = NonNullable<ReturnType<typeof useActiveCheckout>["member"]>;

function projectTile(p: Project, active: boolean, header?: ReactElement, expanded?: boolean) {
  const link = <Link to="/bots/$projectKey" params={{ projectKey: p.projectKey }} />;
  const glyph = cn("grid size-5 place-items-center rounded-md text-2xs", scopeAccent(p.projectKey));
  return (
    <RailItem
      key={p.projectKey}
      active={active}
      itemKey={`project:${p.projectKey}`}
      label={pipLabel(p.displayName, p)}
      expanded={expanded}
      render={header ?? link}
    >
      <span className={glyph}>{p.monogram}</span>
      <ScopePip active={p.active} needsYou={p.needsYou} />
    </RailItem>
  );
}

function ActiveProject({ project, member }: { project: Project; member: Member }) {
  const match = useMatch({ from: "/_chat/bots/$projectKey", shouldThrow: false });
  const place = { environmentId: member.environmentId, cwd: member.workspaceRoot };
  const [expanded, setExpanded] = useState(false);
  const bots = useProjectTeam(place).filter((m) => m.kind === "bot");
  const canToggle = Boolean(match && !match.search.bot && !match.search.lens && bots.length > 0);
  const open = expanded && bots.length > 0;
  const search = { env: place.environmentId, root: place.cwd };
  const params = { projectKey: project.projectKey };
  const action = canToggle ? (
    <button type="button" aria-expanded={open} onClick={() => setExpanded(!expanded)} />
  ) : (
    <Link to="/bots/$projectKey" params={params} search={search} />
  );
  const header = projectTile(project, true, action, open);
  if (!open) return header;
  return (
    <div className="flex flex-col items-center gap-1 rounded-(--tile-radius) border border-sidebar-border bg-muted/60 p-0.75">
      {header}
      {bots.slice(0, 4).map(({ bot }) => (
        <SharedTooltipTrigger
          key={bot.id}
          label={bot.name}
          side="right"
          render={
            <Link
              to="/bots/$projectKey"
              params={params}
              search={{ bot: bot.id, ...search }}
              aria-label={bot.name}
              className={cn(
                "grid size-[26px] place-items-center rounded-md text-2xs font-bold hover:ring-1 hover:ring-ring aria-[current=page]:ring-1 aria-[current=page]:ring-primary",
                scopeAccent(bot.id),
              )}
            />
          }
        >
          {projectTileMonogram(bot.name)}
        </SharedTooltipTrigger>
      ))}
    </div>
  );
}

export function JeonGuScopeRail({
  reserveTrafficLights = false,
}: {
  readonly reserveTrafficLights?: boolean;
}) {
  const { activeScope, allAttention, goToClassicCode, projects, groups } = useRailModel();
  const activeKey = activeScope.kind === "project" ? activeScope.projectKey : null;
  const { member, search } = useActiveCheckout(groups.find((g) => g.projectKey === activeKey));
  return (
    <nav
      aria-label="Workspace scope"
      data-slot="jeongu-scope-rail"
      className={cn(
        "relative z-30 hidden h-full w-(--scope-rail-width) shrink-0 flex-col items-center border-r border-sidebar-border bg-sidebar surface-grain pb-2 [-webkit-app-region:no-drag] md:flex",
        "[--tile-radius:11px] [--tile-active-radius:9px]",
        reserveTrafficLights ? "pt-(--workspace-topbar-height)" : "pt-2",
      )}
    >
      <div className="flex flex-col items-center gap-1">
        <RailItem
          active={activeScope.kind === "code"}
          itemKey="code"
          label="Classic All-Code"
          onClick={goToClassicCode}
        >
          <Code2Icon />
        </RailItem>
        <RailItem
          active={activeScope.kind === "all"}
          itemKey="all"
          label={pipLabel("All bot workspaces", allAttention)}
          render={<Link to="/bots" activeOptions={{ exact: true }} />}
        >
          <span className="text-2xs font-semibold leading-none">All</span>
          <ScopePip {...allAttention} />
        </RailItem>
      </div>
      <div aria-hidden="true" className="my-1.5 h-px w-6 shrink-0 bg-sidebar-border" />
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-1 [scrollbar-width:none]">
        {projects.map((p) => {
          const { projectKey } = p;
          if (projectKey !== activeKey) return projectTile(p, false);
          if (member) return <ActiveProject key={projectKey} project={p} member={member} />;
          return projectTile(
            p,
            true,
            <Link to="/bots/$projectKey" params={{ projectKey }} search={search} />,
          );
        })}
      </div>
      <div className="mt-auto flex flex-col items-center gap-1 pt-2">
        <RailItem
          active={activeScope.kind === "setup"}
          itemKey="setup"
          label="Setup Architect"
          render={<Link to="/bots/setup" />}
        >
          <PlusIcon />
        </RailItem>
        <RailItem
          active={activeScope.kind === "settings"}
          itemKey="settings"
          label="Settings"
          render={<Link to="/settings" />}
        >
          <SettingsIcon />
        </RailItem>
      </div>
    </nav>
  );
}

export function JeonGuNarrowScopeSwitcher() {
  const { activeScope, allAttention, goToClassicCode } = useRailModel();
  const inBots =
    activeScope.kind === "all" || activeScope.kind === "project" || activeScope.kind === "setup";
  return (
    <Button
      aria-label={
        inBots ? "Switch to Classic All-Code" : pipLabel("Open bot workspaces", allAttention)
      }
      className="pointer-events-auto relative w-20 shrink-0 [-webkit-app-region:no-drag] md:hidden"
      data-scope-switcher-target={inBots ? "code" : "bots"}
      data-slot="jeongu-narrow-scope-switcher"
      onClick={inBots ? goToClassicCode : undefined}
      render={inBots ? undefined : <Link to="/bots" />}
      size="sm-pill"
      variant={inBots ? "secondary" : "outline"}
    >
      {inBots ? <Code2Icon className="size-3.5" /> : <BotIcon className="size-3.5" />}
      <span>{inBots ? "Code" : "Bots"}</span>
      {inBots ? null : <ScopePip {...allAttention} />}
    </Button>
  );
}
