import { useLocation } from "@tanstack/react-router";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useClientSettings } from "../../hooks/useSettings";
import {
  type ActiveScope,
  botsShown,
  parseScopeSearchParam,
  resolveShellScope,
  type ShellScopes,
} from "./jeonguScopeRail.logic";
import { TOO_NARROW_FOR_BAR } from "./projectScope";
import { useBotsAvailability } from "./useBotsEnabled";

export function useShellScopes(): ShellScopes {
  const enabled = useClientSettings((s) => s.sidebarProjectBarEnabled);
  const tooNarrow = useMediaQuery(TOO_NARROW_FOR_BAR);
  return { projectBar: enabled && !tooNarrow, bots: useBotsAvailability() };
}

/** Every thread, whatever the address has, while neither the project bar nor Bots can show one. */
export function useActiveScope(): ActiveScope {
  const shell = useShellScopes();
  const pathname = useLocation({ select: (l) => l.pathname });
  const searchScope = useLocation({
    select: (l) => parseScopeSearchParam((l.search as Record<string, unknown>).scope),
  });
  return resolveShellScope(shell, pathname, searchScope);
}

/** Whether the bar and the project view show their bot parts. */
export function useBotsShown(): boolean {
  const pathname = useLocation({ select: (l) => l.pathname });
  return botsShown(useBotsAvailability(), pathname);
}
