import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { environmentShell } from "../../state/shell";
import { anyEnvironmentStartingAtom } from "../workflows/useWorkflowEnvironmentIds";
import { type BotsAvailability, resolveBotsAvailability } from "./jeonguScopeRail.logic";

const botEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.botsEnabled === true);
});
export const botsAvailabilityAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  const computers = Array.from(
    enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom)),
    (id) => ({
      connected: connectedIds.includes(id),
      botsEnabled: configs.get(id)?.settings.botsEnabled,
    }),
  );
  return resolveBotsAvailability(computers, get(anyEnvironmentStartingAtom));
});

export function useBotsAvailability(): BotsAvailability {
  return useAtomValue(botsAvailabilityAtom);
}

/** Whether at least one connected computer has bots turned on in Labs. */
export function useBotsEnabled(): boolean {
  return useBotsAvailability() === "on";
}

/**
 * Whether the bot pages may show. An open one stays while the computer that had bots on is away, so
 * a team being edited in Setup is not lost, and closes once that computer reports them off.
 */
export function useBotPagesOpen(): boolean {
  const onIds = useAtomValue(botEnvironmentIdsAtom);
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  // Computers seen connected with bots on during this visit; cached settings alone never count.
  const [seenIds, setSeenIds] = useState(onIds);
  const newIds = onIds.filter((id) => !seenIds.includes(id));
  if (newIds.length > 0) setSeenIds([...seenIds, ...newIds]);
  return seenIds.some((id) => configs.get(id)?.settings.botsEnabled === true);
}

export interface BotComputers {
  readonly status: "starting" | "none" | "connected";
  /** `partial` when a computer that is away has never sent its projects. */
  readonly projects: "loading" | "partial" | "loaded";
  /** Computers that are away and may have runs. */
  readonly away: ReadonlyArray<EnvironmentId>;
}

const botComputersAtom = Atom.make((get): BotComputers => {
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  const configs = get(environmentPresentations.serverConfigsAtom);
  let loading = get(anyEnvironmentStartingAtom);
  const status = loading ? "starting" : connected.size > 0 ? "connected" : "none";
  let partial = false;
  const away: EnvironmentId[] = [];
  for (const id of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const isConnected = connected.has(id);
    const connecting = get(environmentPresentations.connectionPhaseAtom(id)) === "connecting";
    const loaded = get(environmentShell.hasSnapshotAtom(id));
    loading ||= connecting || (isConnected && !loaded);
    partial ||= !loaded;
    if (!isConnected && !connecting && configs.get(id)?.settings.workflowsEnabled !== false)
      away.push(id);
  }
  return { status, projects: loading ? "loading" : partial ? "partial" : "loaded", away };
}).pipe(Atom.withEquality<BotComputers>(Equal.equals));

/** What the computers have said so far, so no bot page calls something off or missing too early. */
export function useBotComputers(): BotComputers {
  return useAtomValue(botComputersAtom);
}
