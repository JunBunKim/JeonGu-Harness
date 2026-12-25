import {
  makeDirectDrafts,
  makeRoomDrafts,
  type JeonGuDrafts,
} from "@t3tools/client-runtime/state/jeongu-drafts";
import { useSyncExternalStore } from "react";
import { randomUUID } from "../../lib/utils";

const storage = () => window.sessionStorage;
export const roomDrafts = makeRoomDrafts(storage, randomUUID);
export const directDrafts = makeDirectDrafts(storage);

export function useJeonGuDraft<Draft>(drafts: JeonGuDrafts<Draft>, key: string): Draft {
  return useSyncExternalStore(drafts.subscribe, () => drafts.read(key));
}
