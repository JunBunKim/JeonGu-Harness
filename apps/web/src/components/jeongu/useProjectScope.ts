import { useLocation } from "@tanstack/react-router";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useClientSettings } from "../../hooks/useSettings";
import { resolveNamedProject } from "./jeonguScopeRail.logic";
import { TOO_NARROW_FOR_BAR } from "./projectScope";

export function useProjectBarShown(): boolean {
  const enabled = useClientSettings((s) => s.sidebarProjectBarEnabled);
  const tooNarrow = useMediaQuery(TOO_NARROW_FOR_BAR);
  return enabled && !tooNarrow;
}

/** Undefined, whatever the address names, while the project bar is not there to choose with. */
export function useChosenProject(): string | undefined {
  const barShown = useProjectBarShown();
  const named = useLocation({ select: (l) => resolveNamedProject(l.pathname, l.search) });
  return barShown ? named : undefined;
}
