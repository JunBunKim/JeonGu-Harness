import { projectTileMonogram } from "@t3tools/client-runtime/bot-team";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { AlertCircleIcon, CheckIcon, LayoutGridIcon, XIcon } from "lucide-react";
import { useState, type MouseEvent } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { SidebarChromeFooter, SidebarChromeHeader } from "../sidebar/SidebarChrome";
import { Button } from "../ui/button";
import { Dialog, DialogTrigger } from "../ui/dialog";
import { SidebarContent, SidebarHeader, useSidebar } from "../ui/sidebar";
import * as Home from "./jeonguBotsHome.logic";
import { JeonGuProjectPlace } from "./JeonGuProjectPlace";
import { JeonGuQuickDmPinDialog } from "./JeonGuQuickDmPinDialog";
import { useScopeSummary } from "./JeonGuScopeRail";
import { scopeAccent } from "./jeonguScopeRail.logic";

const row =
  "flex items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-xs hover:bg-secondary";
const tile = "grid size-[20px] shrink-0 place-items-center rounded-md text-2xs font-bold";
const pill = "ms-auto rounded-full bg-secondary px-2 py-0.5 text-2xs tabular-nums";
const warning = "bg-warning/15 text-warning-foreground";

export function JeonGuAllHomeSidebar() {
  const gt = useGT();
  const { projects, allAttention, groups, labels } = useScopeSummary();
  const { isMobile, setOpenMobile } = useSidebar();
  const { presentationById } = useEnvironments();
  const pins = useClientSettings((s) => s.botQuickDmPins);
  const targets = pins.map((pin) => Home.resolvePinnedBotTarget(groups, pin));
  const [editingPins, setEditingPins] = useState(false);
  const home = useMatch({ from: "/_chat/bots/", shouldThrow: false });
  const active = home && (home.search.view ?? "needs");
  const close = () => isMobile && setOpenMobile(false);
  const navigate = useNavigate();
  const { copyToClipboard } = useCopyToClipboard<void>();
  type Pin = (typeof pins)[number];
  const unpin = (pin: Pin) =>
    void persistClientSettingsUpdate((s) => ({
      ...s,
      botQuickDmPins: s.botQuickDmPins.filter((p) => !Home.isBotQuickDmPinned([pin], p)),
    })).catch(() => undefined);
  const openPinMenu = async (event: MouseEvent, pin: Pin, target: (typeof targets)[number]) => {
    event.preventDefault();
    const clicked = await readLocalApi()
      ?.contextMenu.show(
        [
          { id: "open", label: gt`Open specialist`, disabled: target === null },
          { id: "unpin", label: gt`Unpin from Quick DMs`, icon: "pin-off" },
          { id: "copy", label: gt`Copy @mention` },
        ],
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .catch(() => null);
    if (clicked === "unpin") unpin(pin);
    else if (clicked === "copy") copyToClipboard(`@${pin.botId}`);
    else if (clicked === "open" && target) {
      close();
      void navigate({
        to: "/bots/$projectKey",
        params: { projectKey: target.group.projectKey },
        search: target.search,
      });
    }
  };
  const views = [
    ["board", gt`All Board`, LayoutGridIcon, projects.length, "bg-info"],
    [
      "needs",
      gt({ context: "runs that wait for the user" })`Needs You`,
      AlertCircleIcon,
      allAttention.needsYou,
      "bg-warning",
    ],
    ["checks", gt`Checks & Runs`, CheckIcon, allAttention.active, "bg-success"],
  ] as const;
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarHeader>
        <div className="flex items-center border-b pb-2 text-sm font-semibold">
          <T>All Projects</T> <span className={pill}>{projects.length}</span>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label={gt`All Projects`} className="flex flex-col gap-1 px-2">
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
              {gt`Quick DMs (${{ count: pins.length }})`}
            </h2>
            <Dialog open={editingPins} onOpenChange={setEditingPins}>
              <DialogTrigger
                aria-label={gt`Edit Quick DMs`}
                render={<Button size="xs" variant="ghost" />}
              >
                <T context="button that opens the Quick DM list for editing">Edit</T>
              </DialogTrigger>
              {editingPins && <JeonGuQuickDmPinDialog groups={groups} labels={labels} />}
            </Dialog>
          </div>
          {pins.length === 0 && (
            <p className="px-2 text-xs text-muted-foreground">
              <T>Click ☆ to pin in Quick DMs</T>
            </p>
          )}
          {pins.map((pin, index) => {
            const env = presentationById.get(pin.environmentId);
            const connected = env?.connection.phase === "connected";
            const target = targets[index] ?? null;
            const onContextMenu = (event: MouseEvent) =>
              void openPinMenu(event, pin, connected ? target : null);
            const envLabel = () => env?.entry.target.label ?? pin.environmentId;
            const project = target ? labels.get(target.group.projectKey) : undefined;
            const naming = [pin, target, envLabel, project] as const;
            const label = Home.formatQuickDmPinLabel(...naming);
            const repeated = targets.some(
              (other, i) =>
                i !== index && other?.group === target?.group && pins[i]?.botId === pin.botId,
            );
            const key = JSON.stringify([pin.environmentId, pin.workspaceRoot, pin.botId]);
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
            return target && connected ? (
              <Link
                key={key}
                to="/bots/$projectKey"
                params={{ projectKey: target.group.projectKey }}
                search={target.search}
                onClick={close}
                onContextMenu={onContextMenu}
                aria-label={label}
                className={row}
              >
                {content}
              </Link>
            ) : (
              <div
                key={key}
                onContextMenu={onContextMenu}
                className={cn(row, "text-muted-foreground")}
              >
                {content}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Unpin ${{ label }}`}
                  onClick={() => unpin(pin)}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            );
          })}
        </nav>
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}
