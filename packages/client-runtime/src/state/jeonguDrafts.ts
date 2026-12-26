import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

/** Key-value storage for this session only; any call may throw. */
interface DraftStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

interface DraftPlace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
}

const placeKey = (p: DraftPlace) => [
  p.environmentId,
  p.projectId,
  normalizeProjectPathForComparison(p.workspaceRoot),
];
export const roomDraftKey = (place: DraftPlace) => JSON.stringify(placeKey(place));
export const directDraftKey = (
  p: DraftPlace & { readonly botId: string; readonly threadId: ThreadId | null },
) => JSON.stringify([...placeKey(p), p.botId, p.threadId]);

const RoomDraft = Schema.Struct({ text: Schema.String, idempotencyKey: Schema.String });
const DirectDraft = Schema.Struct({
  text: Schema.String,
  exitNote: Schema.String,
  pendingNote: Schema.NullOr(Schema.String),
});

function makeDrafts<Saved, Draft extends Saved>(
  name: string,
  schema: Schema.Codec<Saved>,
  empty: Draft,
  storage: () => DraftStorage,
) {
  const json = Schema.fromJsonString(schema);
  const decode = Schema.decodeUnknownSync(json);
  const encode = Schema.encodeSync(json);
  const blank = encode(empty);
  const held = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const storageKey = (key: string) => `jeongu.${name}-draft.${key}`;

  const read = (key: string): Draft => {
    let draft = held.get(key);
    if (draft === undefined) {
      draft = empty;
      try {
        const stored = storage().getItem(storageKey(key));
        if (stored !== null) draft = { ...empty, ...decode(stored) };
      } catch {
        // Broken or blocked storage reads as no draft.
      }
      held.set(key, draft);
    }
    return draft;
  };

  const update = (key: string, patch: Partial<Draft>) => {
    const draft = { ...read(key), ...patch };
    held.set(key, draft);
    const value = encode(draft);
    try {
      // Removed first: a write that fails must not leave older text to come back after a reload.
      storage().removeItem(storageKey(key));
      if (value !== blank) storage().setItem(storageKey(key), value);
    } catch {
      // The draft still lives in memory.
    }
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return { read, update, subscribe };
}

export type JeonGuDrafts<Draft> = {
  readonly read: (key: string) => Draft;
  readonly subscribe: (listener: () => void) => () => void;
};

/** A Team Room draft keeps its key until it is edited or sent, so a retry never starts twice. */
export function makeRoomDrafts(storage: () => DraftStorage, newKey: () => string) {
  const empty = { text: "", idempotencyKey: "" };
  const { read, update, subscribe } = makeDrafts("room", RoomDraft, empty, storage);
  return {
    read,
    subscribe,
    edit: (key: string, text: string) => update(key, { text, idempotencyKey: "" }),
    startSend: (key: string) => {
      const idempotencyKey = read(key).idempotencyKey || newKey();
      update(key, { idempotencyKey });
      return idempotencyKey;
    },
    /** A late reply leaves a draft edited since that send alone. */
    finishSend: (key: string, idempotencyKey: string) => {
      if (read(key).idempotencyKey === idempotencyKey) update(key, empty);
    },
  };
}

/** `sending` is never saved. It outlives the page because direct messages have no retry key. */
export const makeDirectDrafts = (storage: () => DraftStorage) =>
  makeDrafts(
    "direct",
    DirectDraft,
    { text: "", exitNote: "", pendingNote: null as string | null, sending: false },
    storage,
  );
