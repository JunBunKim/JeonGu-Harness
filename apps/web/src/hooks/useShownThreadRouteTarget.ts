import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useMatches } from "@tanstack/react-router";
import { useState } from "react";

import { resolveNamedProject } from "../components/jeongu/jeonguScopeRail.logic";
import { useProjectBarShown } from "../components/jeongu/useProjectScope";
import { getAppModalReturnThread, isAppModalPage } from "../components/sidebar/mainAppLocation";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

function threadRouteTargetKey(target: ThreadRouteTarget | null) {
  if (!target) return null;
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : target.draftId;
}

/** Settings and Usage render over the thread that opened them; that thread stays the shown one. */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const modalOpen = useMatches({
    select: (matches) => matches.some((match) => isAppModalPage(match.pathname)),
  });
  const projectBarShown = useProjectBarShown();
  const routeScope = useMatches({
    select: (matches) => {
      const match = matches.at(-1);
      return match && resolveNamedProject(match.pathname, match.search);
    },
  });
  const [background, setBackground] = useState(() =>
    modalOpen ? getAppModalReturnThread() : { target: routeTarget, scope: routeScope },
  );
  if (
    !modalOpen &&
    (background.scope !== routeScope ||
      threadRouteTargetKey(background.target) !== threadRouteTargetKey(routeTarget))
  ) {
    setBackground({ target: routeTarget, scope: routeScope });
  }
  const shownScope = modalOpen ? background.scope : routeScope;
  return {
    shownTarget: modalOpen ? background.target : routeTarget,
    /** The project chosen while `shownTarget` is open; none while no bar can show it. */
    shownScope: projectBarShown ? shownScope : undefined,
    modalOpen,
  };
}
