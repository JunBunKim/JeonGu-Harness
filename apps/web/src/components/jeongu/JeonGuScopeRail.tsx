// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { BotIcon, Code2Icon, PlusIcon, SettingsIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { cn } from "../../lib/utils";
import { jeonguWorkflowCountsAcross } from "../../state/jeonguWorkflowCounts";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import {
  parseScopeSearchParam,
  resolveActiveScope,
  summarizeScopeRail,
} from "./jeonguScopeRail.logic";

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
        "pointer-events-none absolute top-1 right-1 rounded-full ring-2 ring-sidebar",
        needsYou > 0 ? "size-2 bg-warning" : "size-1.5 bg-primary",
      )}
    />
  );
}

export function useActiveScope() {
  const pathname = useLocation({ select: (l) => l.pathname });
  const searchScope = useLocation({
    select: (l) => parseScopeSearchParam((l.search as Record<string, unknown>).scope),
  });
  const validKeys = new Set(
    useSidebarProjectGroups().flatMap((g) => (g.archived || g.isScratch ? [] : [g.projectKey])),
  );
  return resolveActiveScope(pathname, validKeys, searchScope);
}

function useRailModel() {
  const router = useRouter();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (l) => l.pathname });
  const searchScope = useLocation({
    select: (l) => parseScopeSearchParam((l.search as Record<string, unknown>).scope),
  });
  const envKey = JSON.stringify([...useWorkflowEnvironmentIds()].toSorted());
  const counts = useAtomValue(jeonguWorkflowCountsAcross(envKey));
  const { allAttention, projects } = summarizeScopeRail(useSidebarProjectGroups(), counts);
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
    void navigate({ to: "/" });
  };
  return { activeScope, allAttention, goToClassicCode, projects };
}

function RailItem({
  active,
  itemKey,
  label,
  render,
  onClick,
  children,
}: {
  readonly active: boolean;
  readonly itemKey: string;
  readonly label: string;
  readonly render?: ReactElement<Record<string, unknown>>;
  readonly onClick?: () => void;
  readonly children: ReactNode;
}) {
  const btn = (
    <Button
      aria-current={active ? "page" : undefined}
      aria-label={label}
      className="relative shrink-0"
      data-active={active ? "true" : "false"}
      data-scope-rail-item={itemKey}
      onClick={onClick}
      render={render}
      size="icon"
      variant={active ? "secondary" : "ghost"}
    />
  );
  return (
    <SharedTooltipTrigger label={label} side="right" render={btn}>
      {children}
    </SharedTooltipTrigger>
  );
}

export function JeonGuScopeRail({
  reserveTrafficLights = false,
}: {
  readonly reserveTrafficLights?: boolean;
}) {
  const { activeScope, allAttention, goToClassicCode, projects } = useRailModel();
  return (
    <nav
      aria-label="Workspace scope"
      data-slot="jeongu-scope-rail"
      className={cn(
        "relative z-30 hidden h-full w-(--scope-rail-width) shrink-0 flex-col items-center border-r border-sidebar-border bg-sidebar surface-grain pb-2 [-webkit-app-region:no-drag] md:flex",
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
      <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-0.5">
        {projects.map((p) => (
          <RailItem
            key={p.projectKey}
            active={activeScope.kind === "project" && activeScope.projectKey === p.projectKey}
            itemKey={`project:${p.projectKey}`}
            label={pipLabel(p.displayName, p)}
            render={<Link to="/bots/$projectKey" params={{ projectKey: p.projectKey }} />}
          >
            <span className="text-xs font-semibold tracking-tight leading-none">{p.monogram}</span>
            <ScopePip active={p.active} needsYou={p.needsYou} />
          </RailItem>
        ))}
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
