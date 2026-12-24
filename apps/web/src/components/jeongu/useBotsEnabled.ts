import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { environmentPresentations, environmentSummaries } from "../../state/presentation";

const botEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.botsEnabled === true);
});
const botsEnabledAtom = Atom.map(botEnvironmentIdsAtom, (ids) => ids.length > 0);

/** Whether at least one connected computer has bots turned on in Labs. */
export function useBotsEnabled(): boolean {
  return useAtomValue(botsEnabledAtom);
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
