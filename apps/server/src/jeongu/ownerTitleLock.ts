import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface OwnerTitleLock {
  readonly threadId: ThreadId;
  readonly lockedTitle: string;
  readonly lockedBy: string;
  readonly lockedAt: string;
}

export type AutoRetitleDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: "owner_locked" | "regeneration_pending" };

interface OwnerTitleLockRow {
  readonly thread_id: string;
  readonly locked_title: string;
  readonly locked_by: string;
  readonly locked_at: string;
}

export function decideAutoRetitle(input: {
  readonly ownerLock: OwnerTitleLock | null;
  readonly isOwnerInitiated: boolean;
  readonly titleRegenerationPending: boolean;
}): AutoRetitleDecision {
  if (input.ownerLock !== null && !input.isOwnerInitiated) {
    return { allow: false, reason: "owner_locked" };
  }
  if (input.titleRegenerationPending && !input.isOwnerInitiated) {
    return { allow: false, reason: "regeneration_pending" };
  }
  return { allow: true };
}

export const lockOwnerThreadTitle = Effect.fn("OwnerTitleLock.lock")(function* (input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly lockedBy?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const lockedBy = input.lockedBy ?? "owner";
  const lockedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO jeongu_owner_title_locks (thread_id, locked_title, locked_by, locked_at)
    VALUES (${input.threadId}, ${input.title}, ${lockedBy}, ${lockedAt})
    ON CONFLICT(thread_id) DO UPDATE SET
      locked_title = excluded.locked_title,
      locked_by = excluded.locked_by,
      locked_at = excluded.locked_at
  `;
  return {
    threadId: input.threadId,
    lockedTitle: input.title,
    lockedBy,
    lockedAt,
  } satisfies OwnerTitleLock;
});

export const getOwnerTitleLock = Effect.fn("OwnerTitleLock.get")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<OwnerTitleLockRow>`
    SELECT thread_id, locked_title, locked_by, locked_at
    FROM jeongu_owner_title_locks WHERE thread_id = ${threadId}
  `;
  if (row === undefined) return null;
  const { thread_id, locked_title, locked_by, locked_at } = row;
  return {
    threadId: ThreadId.make(thread_id),
    lockedTitle: locked_title,
    lockedBy: locked_by,
    lockedAt: locked_at,
  } satisfies OwnerTitleLock;
});

export const clearOwnerTitleLock = Effect.fn("OwnerTitleLock.clear")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM jeongu_owner_title_locks WHERE thread_id = ${threadId}`;
});
