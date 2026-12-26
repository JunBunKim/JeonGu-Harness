import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";

export const RECENT_THREAD_LIMIT = 10;

/** Persisted, non-archived, non-moved threads among `visible` (includes subagents opened in main view). */
export function openableThreadKeys(
  visible: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  const active = visible.filter((t) => t.archivedAt === null);
  const moved = movedThreadCopyKeys(active);
  return new Set(
    active
      .map((t) => scopeThreadRef(t.environmentId, t.id))
      .filter((ref) => !moved.has(threadKey(ref)))
      .map(scopedThreadKey),
  );
}

interface RecentThreadFillCandidate {
  readonly key: string;
  readonly recentUse: number;
}

/** Visits come first and are never cut; fill candidates top the list up to the limit. */
export function recentThreadList(
  visits: readonly string[],
  visibleKeys: ReadonlySet<string>,
  fill: readonly RecentThreadFillCandidate[] | (() => readonly RecentThreadFillCandidate[]),
): { readonly keys: readonly string[]; readonly ownCount: number } {
  const keys = visits.filter((key) => visibleKeys.has(key));
  const ownCount = keys.length;
  if (ownCount >= RECENT_THREAD_LIMIT) return { keys, ownCount };
  const candidates = typeof fill === "function" ? fill() : fill;
  const seen = new Set(keys);
  for (const candidate of candidates.toSorted((a, b) => b.recentUse - a.recentUse)) {
    if (keys.length >= RECENT_THREAD_LIMIT) break;
    if (seen.has(candidate.key) || !visibleKeys.has(candidate.key)) continue;
    seen.add(candidate.key);
    keys.push(candidate.key);
  }
  return { keys, ownCount };
}
