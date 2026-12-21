import { Atom } from "effect/reactivity";
import { useLayoutEffect, useRef } from "react";
import { makeBotsPanelRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useSidebar } from "../ui/sidebar";
import { activeReviewPanelTargetAtom } from "../workflows/reviewCard.logic";
import type { ActiveScope } from "./jeonguScopeRail.logic";

const jeonguRightPanelAtom = Atom.make<{
  readonly open: boolean;
  readonly tab: "preview" | "bot" | "checks" | "runs";
}>({ open: false, tab: "preview" }).pipe(Atom.keepAlive);
const sidebarAutoTuckedAtom = Atom.make(false).pipe(Atom.keepAlive);

function closeActiveReviewFilePanel() {
  const t = appAtomRegistry.get(activeReviewPanelTargetAtom);
  if (!t) return;
  const ref = makeBotsPanelRef(t.environmentId, `${t.cwd}:${t.questionKey}`);
  useRightPanelStore.getState().closeAllSurfaces(ref);
  appAtomRegistry.set(activeReviewPanelTargetAtom, null);
}

export function clearSidebarAutoTuck() {
  appAtomRegistry.set(sidebarAutoTuckedAtom, false);
}

function restoreAutoTuckedSidebar(setOpen: (open: boolean) => void) {
  if (!appAtomRegistry.get(sidebarAutoTuckedAtom)) return;
  clearSidebarAutoTuck();
  // setOpen restores only the persisted desktop preference, never the mobile sheet.
  setOpen(true);
}

export function JeonGuPanelCoordination({ scope }: { scope: ActiveScope }) {
  const { open, setOpen } = useSidebar();
  const key = scope.kind === "project" ? `project:${scope.projectKey}` : scope.kind;
  const previous = useRef(key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconcile the sidebar store with committed scope changes and manual reopens
  useLayoutEffect(() => {
    if (open) clearSidebarAutoTuck();
    else if (previous.current !== key) restoreAutoTuckedSidebar(setOpen);
    previous.current = key;
  }, [key, open, setOpen]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coordinate the two panel stores and restore the desktop preference before unload
  useLayoutEffect(() => {
    const restore = () => restoreAutoTuckedSidebar(setOpen);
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
  }, [setOpen]);
  return null;
}
