import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { ThreadListActivity } from "@t3tools/client-runtime/state/thread-list";
import { useGT } from "gt-react";
import { ChevronDownIcon, InboxIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SIDEBAR_SORTABLE_DRAG_DISABLED, TopStatusIcon } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      // Electron's fallback edit menu would offer a document-wide Select All here.
      onContextMenu={(event) => event.preventDefault()}
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
  /** Stays under the label, above the section's rows. */
  children?: ReactNode;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("pointer-events-none relative mx-0.5 -mb-px", props.visible && "pt-6")}
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
      {props.children}
    </SortableSidebarMarker>
  );
}

// At the narrowest sidebar the labels need the icons' room.
const ACTIVITY_ICON_CLASS_NAME = "@max-[13.5rem]:hidden";

function ActivityControl(props: {
  row: string;
  icon: ReactNode;
  label: string;
  count: number;
  /** Read after the count while the hidden threads need the user. */
  attention?: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="xs"
      className="w-full min-w-0"
      data-sidebar-row={props.row}
      aria-expanded={props.expanded}
      aria-label={`${props.label} ${props.count}${props.attention ?? ""}`}
      onClick={props.onToggle}
    >
      {props.icon}
      <span className="min-w-0 flex-1 truncate text-left">{props.label}</span>
      {props.attention ? <TopStatusIcon icon="input" className="text-warning-foreground" /> : null}
      <span className="tabular-nums text-sidebar-muted-foreground">{props.count}</span>
      <ChevronDownIcon className={cn("size-3", !props.expanded && "-rotate-90")} />
    </Button>
  );
}

/** Two buttons above the active threads. Each shows how many it covers and folds their rows. */
export function SidebarActivityControls(props: {
  activity: Omit<ThreadListActivity<never>, "orderKeys">;
  inboxExpanded: boolean;
  onToggleInbox: () => void;
  workingExpanded: boolean;
  onToggleWorking: () => void;
}) {
  const gt = useGT();
  return (
    <div className="@container pointer-events-auto py-1">
      <div className="grid grid-cols-2 gap-1.5">
        <ActivityControl
          row="activity:inbox"
          icon={<InboxIcon className={ACTIVITY_ICON_CLASS_NAME} />}
          label={gt({ context: "sidebar section" })`Inbox`}
          count={props.activity.inboxCount}
          attention={
            props.activity.inboxNeedsAttention && !props.inboxExpanded
              ? gt({ context: "project folder status, read after its name" })`, needs you`
              : null
          }
          expanded={props.inboxExpanded}
          onToggle={props.onToggleInbox}
        />
        <ActivityControl
          row="activity:working"
          icon={
            <TopStatusIcon
              icon="working"
              className={cn("text-info-foreground", ACTIVITY_ICON_CLASS_NAME)}
            />
          }
          label={gt({ context: "sidebar section" })`Working`}
          count={props.activity.workingCount}
          expanded={props.workingExpanded}
          onToggle={props.onToggleWorking}
        />
      </div>
    </div>
  );
}

export function SidebarSectionHeader(props: {
  marker: "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf = props.marker === "snoozed-header" ? "snoozed" : "settled";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={props.count > 0 ? `shelf:${shelf}` : undefined}
        onClick={props.count > 0 ? props.toggle.onToggle : undefined}
        expanded={props.count > 0 ? props.toggle.expanded : undefined}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={props.count > 0 ? `sidebar-${shelf}-shelf-toggle` : undefined}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}
