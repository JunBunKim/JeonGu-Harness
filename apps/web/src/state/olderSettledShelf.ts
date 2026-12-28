import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedSettledThread,
  settledShelfFrontier,
  sortOlderSettledScopes,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentShell } from "./shell";
import { olderSettledThreads, threadFamilies } from "./threads";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();

/**
 * The Settled shelf for one scope when shells leave older settled threads out: which rows it may
 * list, how many threads it holds in all, and the pages read below each environment's cut, whose
 * rows merge into the thread list. `useOlderSettledShelfGrowth` reads the next pages.
 */
export function useOlderSettledShelf(input: {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** A collapsed shelf mounts no pages, so a reconnect reads none; expanding restores them. */
  readonly expanded: boolean;
  /** Rows the shelf shows; pages are read until it lists that many. */
  readonly visibleCount: number;
}) {
  const scopes = sortOlderSettledScopes(input.scopes);
  const scopeKey = JSON.stringify(scopes);
  const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
  const pages = requested.scopeKey === scopeKey && input.expanded ? requested.pages : NO_PAGES;
  const shelfScopes = scopes.map((scope) => ({
    scope,
    pages: pages.get(scope.environmentId) ?? 0,
  }));
  const shelfKey = JSON.stringify(shelfScopes);
  const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the requested older settled pages into the thread family registry while shown
  useEffect(() => {
    const releases = (JSON.parse(shelfKey) as typeof shelfScopes).flatMap(({ scope, pages }) =>
      pages === 0
        ? []
        : [
            threadFamilies.mountRows(
              appAtomRegistry,
              scope.environmentId,
              olderSettledThreads.rowsKey(scope, pages),
              olderSettledThreads.pageRowsAtom(scope, pages),
            ),
          ],
    );
    return () => {
      for (const release of releases) release();
    };
  }, [shelfKey]);

  const olderOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.older ?? null;
  const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
  const frontier = settledShelfFrontier([...shelf.values()]);
  const loaded = shelfScopes.filter(({ pages }) => pages > 0);
  return {
    environments: shelf,
    visibleCount: input.expanded ? input.visibleCount : 0,
    pages,
    grow: (next: ReadonlyMap<EnvironmentId, number>) => setRequested({ scopeKey, pages: next }),
    isListed: (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier),
    /** Older settled threads in scope that are not local; add it to the local Settled rows. */
    unloadedCount: (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      unloadedOlderSettledCount({ olderSettled: olderOf, scopes, threads }),
    loading: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "pending"),
    failed: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "failed"),
    retry: () => {
      for (const { scope, pages } of loaded) {
        olderSettledThreads.retryPages(appAtomRegistry, scope, pages);
      }
    },
  };
}

/**
 * Reads the next pages while the shelf lists fewer rows than it shows. Returns whether a failed page
 * leaves it short, so only Retry can show more; other environments' loaded rows still reveal.
 */
export function useOlderSettledShelfGrowth(
  shelf: ReturnType<typeof useOlderSettledShelf>,
  listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>,
): boolean {
  const wanted = wantedOlderSettledPages({
    requested: shelf.pages,
    environments: shelf.environments,
    listedCount: listedSettledThreads.length,
    visibleCount: shelf.visibleCount,
  });
  const { grow, pages } = shelf;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more older settled pages when the listed threads cannot fill the visible count
  useEffect(() => {
    if (wanted !== pages) grow(wanted);
  }, [wanted, pages, grow]);
  return shelf.failed && listedSettledThreads.length < shelf.visibleCount;
}

/** Null while a computer's newest older settled page is on its way, then the scopes that have one. */
const newestOlderSettledAtom = Atom.family((scopesKey: string) =>
  Atom.make((get) => {
    const found: OlderSettledScope[] = [];
    let pending = false;
    for (const scope of JSON.parse(scopesKey) as ReadonlyArray<OlderSettledScope>) {
      const { environmentId } = scope;
      const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
      // Right after a restart, only a synced list can say what it left out.
      const synced = get(environmentShell.statusAtom(environmentId)) === "live";
      if (phase === "connecting" || (phase === "connected" && !synced)) pending = true;
      if (phase !== "connected" || !synced) continue;
      const older = get(olderSettledThreads.olderSettledAtom(environmentId));
      if (!scope.projectIds?.some((id) => (older?.counts.get(id) ?? 0) > 0)) continue;
      const pages = get(olderSettledThreads.pagesAtom(scope, 1));
      if (pages.status === "pending") pending = true;
      else if (pages.reads.length > 0) found.push(scope);
    }
    return pending ? null : found;
  }),
);

/**
 * `read()` with the newest older settled threads of these projects in the thread list, for a
 * handler that looks for a thread once. It asks nothing when there are none, and reads without them
 * when their computer is away, fails or takes longer than five seconds.
 */
export async function readWithOlderSettled<A>(
  refs: ReadonlyArray<ScopedProjectRef>,
  read: () => A,
): Promise<A> {
  const scopes = [...new Set(refs.map((ref) => ref.environmentId))].map((environmentId) => ({
    environmentId,
    projectIds: refs.flatMap((ref) => (ref.environmentId === environmentId ? ref.projectId : [])),
  }));
  const answer = Promise.withResolvers<ReadonlyArray<OlderSettledScope>>();
  const stop = appAtomRegistry.subscribe(
    newestOlderSettledAtom(JSON.stringify(sortOlderSettledScopes(scopes))),
    (found) => {
      if (found !== null) answer.resolve(found);
    },
    { immediate: true },
  );
  AbortSignal.timeout(5_000).addEventListener("abort", () => answer.resolve([]), { once: true });
  const releases = (await answer.promise).map((scope) =>
    threadFamilies.mountRows(
      appAtomRegistry,
      scope.environmentId,
      olderSettledThreads.rowsKey(scope, 1),
      olderSettledThreads.pageRowsAtom(scope, 1),
    ),
  );
  try {
    return read();
  } finally {
    for (const release of releases) release();
    stop();
  }
}

/**
 * `read()` with one thread the list leaves out in it. It reads without that thread when it is gone
 * or its computer is away, fails or takes longer than five seconds.
 */
export async function readWithUnlistedThread<A>(
  { environmentId, threadId }: ScopedThreadRef,
  read: () => A,
): Promise<A> {
  const phase = appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId));
  return phase === "connected" || phase === "connecting"
    ? threadFamilies.readWithFamily(appAtomRegistry, environmentId, threadId, read)
    : read();
}

/**
 * Threads of these projects that this client does not hold (older settled threads), for counts
 * shown outside the shelf, such as a removal confirm.
 */
export function readUnloadedThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): number {
  return unloadedOlderSettledCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.olderSettledAtom(environmentId)),
    scopes: [...new Set(members.map((member) => member.environmentId))].map((environmentId) => ({
      environmentId,
      projectIds: members.flatMap((member) =>
        member.environmentId === environmentId ? [member.id] : [],
      ),
    })),
    threads: threads.filter((thread) =>
      members.some(
        (member) => member.environmentId === thread.environmentId && member.id === thread.projectId,
      ),
    ),
  });
}
