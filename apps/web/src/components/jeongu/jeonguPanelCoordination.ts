import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect } from "react";
import {
  type BotPanelTab,
  makeBotsPanelRef,
  selectActiveRightPanel,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { activeReviewPanelTargetAtom } from "../workflows/reviewCard.logic";

const requestedBotTabAtom = Atom.make<BotPanelTab | null>(null).pipe(Atom.keepAlive);

/** Opens a tab on the Bot page now on screen, once that page knows whose panel it shows. */
export function requestBotTab(tab: BotPanelTab) {
  appAtomRegistry.set(requestedBotTabAtom, tab);
}

/** Shows a picked run in the Bot tab already open, or in Preview when it has something to show. */
export function showBotRun(panelRef: ScopedThreadRef, preview: boolean) {
  const { byThreadKey, openBotTab } = useRightPanelStore.getState();
  if (preview || selectActiveRightPanel(byThreadKey, panelRef) !== "bot")
    openBotTab(panelRef, "preview");
}

function closeActiveReviewFilePanel() {
  const target = appAtomRegistry.get(activeReviewPanelTargetAtom);
  if (!target) return;
  const ref = makeBotsPanelRef(target.environmentId, `${target.cwd}:${target.questionKey}`);
  useRightPanelStore.getState().closeAllSurfaces(ref);
  appAtomRegistry.set(activeReviewPanelTargetAtom, null);
}

/** Opens requested tabs in a Bot page's panel, and never shows that panel beside a review's files. */
export function useBotPanelCoordination(panelRef: ScopedThreadRef | null, open: boolean) {
  const requested = useAtomValue(requestedBotTabAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request can arrive before the page's bot has loaded, so it waits in the atom for the panel it belongs to
  useLayoutEffect(() => {
    if (requested === null || panelRef === null) return;
    appAtomRegistry.set(requestedBotTabAtom, null);
    useRightPanelStore.getState().openBotTab(panelRef, requested);
  }, [requested, panelRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request the page could not serve must not open on a later page
  useLayoutEffect(() => () => appAtomRegistry.set(requestedBotTabAtom, null), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coordinates the panel store with the review file panel's atom: the one opened last stays
  useLayoutEffect(() => {
    if (open) closeActiveReviewFilePanel();
    if (panelRef === null) return;
    return appAtomRegistry.subscribe(activeReviewPanelTargetAtom, (target) => {
      if (target) useRightPanelStore.getState().close(panelRef);
    });
  }, [open, panelRef]);
}
