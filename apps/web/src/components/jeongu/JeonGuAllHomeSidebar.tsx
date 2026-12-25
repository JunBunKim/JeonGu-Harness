// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 sidebar defers gt-react translations until post-release
import { Link, useMatch } from "@tanstack/react-router";
import { AlertCircleIcon, CheckIcon, LayoutGridIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { Dialog, DialogTrigger } from "../ui/dialog";
import { SidebarContent, SidebarHeader, useSidebar } from "../ui/sidebar";
import * as Home from "./jeonguBotsHome.logic";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { JeonGuQuickDmPinDialog } from "./JeonGuQuickDmPinDialog";
import { useScopeSummary } from "./JeonGuScopeRail";
import { projectTileMonogram, scopeAccent } from "./jeonguScopeRail.logic";

const row =
  "flex items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-xs hover:bg-secondary";
const tile = "grid size-[20px] shrink-0 place-items-center rounded-md text-2xs font-bold";
const pill = "ms-auto rounded-full bg-secondary px-2 py-0.5 text-2xs tabular-nums";
const warning = "bg-warning/15 text-warning-foreground";

export function JeonGuAllHomeSidebar() {
  const { projects, allAttention, groups, labels } = useScopeSummary();
  const { isMobile, setOpenMobile } = useSidebar();
  const { presentationById } = useEnvironments();
  const pins = useClientSettings((s) => s.botQuickDmPins);
  const targets = pins.map((pin) => Home.resolvePinnedBotTarget(groups, pin));
  const [editingPins, setEditingPins] = useState(false);
  const home = useMatch({ from: "/_chat/bots/", shouldThrow: false });
  const active = home && (home.search.view ?? "needs");
  const close = () => isMobile && setOpenMobile(false);
  const inset = !isMobile && "pl-(--workspace-titlebar-content-left)";
  const views = [
    ["board", "All Board", LayoutGridIcon, projects.length, "bg-info"],
    ["needs", "Needs You", AlertCircleIcon, allAttention.needsYou, "bg-warning"],
    ["checks", "Checks & Runs", CheckIcon, allAttention.active, "bg-success"],
  ] as const;
  return (
    <>
      <SidebarHeader>
        <div className={cn("flex items-center border-b pb-2 text-sm font-semibold", inset)}>
          All Projects <span className={pill}>{projects.length}</span>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="All Projects" className="flex flex-col gap-1 px-2">
          {views.map(([view, label, Icon, count, color]) => (
            <Link
              key={view}
              to="/bots"
              search={{ view }}
              aria-current={active === view ? "page" : undefined}
              onClick={close}
              className={cn(row, active === view && "border-border bg-sidebar-row-selected")}
            >
              <span className={cn(tile, color, "text-primary-foreground")}>
                <Icon className="size-3.5" />
              </span>
              {label}
              <span className={cn(pill, view === "needs" && count > 0 && warning)}>{count}</span>
            </Link>
          ))}
          <div className="mt-3 flex items-center justify-between ps-2">
            <h2 className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
              Quick DMs ({pins.length})
            </h2>
            <Dialog open={editingPins} onOpenChange={setEditingPins}>
              <DialogTrigger
                aria-label="Edit Quick DMs"
                render={<Button size="xs" variant="ghost" />}
              >
                Edit
              </DialogTrigger>
              {editingPins && <JeonGuQuickDmPinDialog groups={groups} labels={labels} />}
            </Dialog>
          </div>
          {pins.map((pin, index) => {
            const env = presentationById.get(pin.environmentId);
            const target = targets[index] ?? null;
            const envLabel = () => env?.entry.target.label ?? pin.environmentId;
            const project = target ? labels.get(target.group.projectKey) : undefined;
            const naming = [pin, target, envLabel, project] as const;
            const label = Home.formatQuickDmPinLabel(...naming);
            const repeated = targets.some(
              (other, i) =>
                i !== index && other?.group === target?.group && pins[i]?.botId === pin.botId,
            );
            const key = JSON.stringify([pin.environmentId, pin.workspaceRoot, pin.botId]);
            const keep = (p: typeof pin) => !Home.isBotQuickDmPinned([pin], p);
            const glyph = cn(tile, scopeAccent(pin.botId));
            const content = (
              <>
                <span className={glyph}>{projectTileMonogram(pin.botId)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{pin.botId}</span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {target?.group.displayName ?? pin.workspaceRoot}
                  </span>
                  <JeonGuProjectPlace
                    place={project?.place || repeated ? Home.quickDmPinPlace(...naming) : undefined}
                  />
                </span>
              </>
            );
            return target && env?.connection.phase === "connected" ? (
              <Link
                key={key}
                to="/bots/$projectKey"
                params={{ projectKey: target.group.projectKey }}
                search={target.search}
                onClick={close}
                aria-label={label}
                className={row}
              >
                {content}
              </Link>
            ) : (
              <div key={key} className={cn(row, "text-muted-foreground")}>
                {content}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Unpin ${label}`}
                  onClick={() =>
                    void persistClientSettingsUpdate((s) => ({
                      ...s,
                      botQuickDmPins: s.botQuickDmPins.filter(keep),
                    })).catch(() => undefined)
                  }
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            );
          })}
        </nav>
      </SidebarContent>
      <footer className="border-t border-sidebar-border p-2 text-2xs text-muted-foreground">
        Pin bots with ☆ in any project
      </footer>
    </>
  );
}
