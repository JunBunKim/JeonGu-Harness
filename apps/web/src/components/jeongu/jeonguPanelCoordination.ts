import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { createElement, useLayoutEffect, useRef, useState } from "react";
import { observeResize } from "../../lib/observeResize";
import { makeBotsPanelRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useSidebar } from "../ui/sidebar";
import { activeReviewPanelTargetAtom } from "../workflows/reviewCard.logic";
import type { ActiveScope } from "./jeonguScopeRail.logic";

type JeonGuRightPanelTab = "preview" | "bot" | "checks" | "runs";
const jeonguRightPanelAtom = Atom.make<{
  readonly open: boolean;
  readonly tab: JeonGuRightPanelTab;
}>({ open: false, tab: "preview" }).pipe(Atom.keepAlive);
const sidebarAutoTuckedAtom = Atom.make<number | null>(null).pipe(Atom.keepAlive);

function closeActiveReviewFilePanel() {
  const t = appAtomRegistry.get(activeReviewPanelTargetAtom);
  if (!t) return;
  const ref = makeBotsPanelRef(t.environmentId, `${t.cwd}:${t.questionKey}`);
  useRightPanelStore.getState().closeAllSurfaces(ref);
  appAtomRegistry.set(activeReviewPanelTargetAtom, null);
}

export function clearSidebarAutoTuck() {
  appAtomRegistry.set(sidebarAutoTuckedAtom, null);
}

export function closeJeonGuPanel() {
  appAtomRegistry.update(jeonguRightPanelAtom, (p) => (p.open ? { ...p, open: false } : p));
}

/** Opens the panel of the page now on screen. A page that unmounts closes it again. */
export function openJeonGuPanel(tab: JeonGuRightPanelTab) {
  appAtomRegistry.set(jeonguRightPanelAtom, { open: true, tab });
}

export const panelSpace = (width: number, inbox = false) => width - 480 - (inbox ? 340 : 0);

export function useJeonGuPanel(hasInboxList = false) {
  const { open, tab: activeTab } = useAtomValue(jeonguRightPanelAtom);
  const [containerWidth, setWidth] = useState(0);
  const sidebar = useSidebar();
  const tucked = useAtomValue(sidebarAutoTuckedAtom);
  const measure = (stage: HTMLElement) => {
    setWidth(stage.clientWidth);
    return observeResize(stage, ([entry]) => {
      if (!entry) return;
      const width = Math.floor(entry.contentRect.width);
      const space = panelSpace(width, hasInboxList);
      if (tucked && (space < 440 || space - tucked >= 440)) clearSidebarAutoTuck();
      setWidth(width);
    });
  };
  const onClose = closeJeonGuPanel;
  const onTabChange = (tab: JeonGuRightPanelTab) => {
    if (!open && sidebar.open && !sidebar.isMobile) {
      const space = panelSpace(containerWidth, hasInboxList);
      const gap = document.querySelector('[data-slot="sidebar-gap"]')?.clientWidth ?? 0;
      if (space < 440 && space + gap >= 440) appAtomRegistry.set(sidebarAutoTuckedAtom, gap);
    }
    openJeonGuPanel(tab);
  };
  return { open, activeTab, onTabChange, onClose, containerWidth, hasInboxList, tucked, measure };
}

export function JeonGuPanelCoordination({ scope }: { scope: ActiveScope }) {
  const { open, isMobile } = useSidebar();
  const tucked = useAtomValue(sidebarAutoTuckedAtom);
  const key = scope.kind === "project" ? `project:${scope.projectKey}` : scope.kind;
  const previous = useRef(key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- relinquish the temporary layout on manual collapse or scope exit
  useLayoutEffect(() => {
    if (!open || isMobile || previous.current !== key) clearSidebarAutoTuck();
    previous.current = key;
  }, [key, open, isMobile]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coordinate the two panel stores and restore the desktop preference before unload
  useLayoutEffect(() => {
    const restore = clearSidebarAutoTuck;
    const stopPanel = appAtomRegistry.subscribe(jeonguRightPanelAtom, (p) =>
      p.open ? closeActiveReviewFilePanel() : restore(),
    );
    const stopReview = appAtomRegistry.subscribe(activeReviewPanelTargetAtom, (target) => {
      if (target && appAtomRegistry.get(jeonguRightPanelAtom).open)
        appAtomRegistry.update(jeonguRightPanelAtom, (p) => ({ ...p, open: false }));
    });
    window.addEventListener("pagehide", restore);
    return () => {
      window.removeEventListener("pagehide", restore);
      stopPanel();
      stopReview();
      restore();
    };
  }, []);
  // SidebarProvider persists every setOpen call. Hide its desktop siblings only for this panel.
  return tucked && open && !isMobile
    ? createElement("span", {
        hidden: true,
        className: "[&~[data-slot=sidebar]]:hidden! [&~[data-sidebar-control]]:hidden!",
      })
    : null;
}
