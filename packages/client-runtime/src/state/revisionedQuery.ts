import type { VcsStatusResult } from "@t3tools/contracts/git";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

// Outside the nodes: a node is dropped once unmounted, and the next read must
// still compare against the revision the query was last read under.
type LastRead = WeakMap<AtomRegistry.AtomRegistry, WeakMap<object, string | null>>;
const readRevisions: LastRead = new WeakMap();
const readDetails: LastRead = new WeakMap();
// Queries whose running read replaced one the workspace overtook: "restarted", or "owed" once the
// workspace overtook that read too.
const overtakenReads: LastRead = new WeakMap();
const lastReadOf = (lastRead: LastRead, registry: AtomRegistry.AtomRegistry) => {
  let byQuery = lastRead.get(registry);
  if (byQuery === undefined) {
    byQuery = new WeakMap();
    lastRead.set(registry, byQuery);
  }
  return byQuery;
};

// A query's own node can go with its last reader while the atom it takes its value from
// (an environment query's cache, on an idle TTL) still holds the value. `has` finds it there.
const isCached = (registry: AtomRegistry.AtomRegistry, query: Atom.Atom<unknown>) =>
  registry.has(query);

const isWaiting = (value: unknown) => AsyncResult.isAsyncResult(value) && value.waiting;

const finishesFirst = new WeakSet<Atom.Atom<unknown>>();

/**
 * Marks a query whose running fetch a new revision must not cancel: `revisionedQuery` lets it
 * settle, then refetches once. Not for a stream, whose result is always waiting.
 */
export const finishBeforeRefetch = <A extends Atom.Atom<unknown>>(query: A): A => {
  finishesFirst.add(query);
  return query;
};

// Queries owed a refetch, outside the nodes as well: any reader that sees the fetch settle starts
// it, and with no reader left the next one does. Keyed by the registry's own `refresh`, the only
// part of the registry that an atom's refresh handler receives.
type Refresh = AtomRegistry.AtomRegistry["refresh"];
const queuedRefetches = new WeakMap<Refresh, WeakSet<object>>();
const queuedOf = (refresh: Refresh) => {
  let queued = queuedRefetches.get(refresh);
  if (queued === undefined) {
    queued = new WeakSet();
    queuedRefetches.set(refresh, queued);
  }
  return queued;
};

// Reads the query and, once no fetch is running, starts the refetch it is owed.
const readQueued = (get: Atom.AtomContext, query: Atom.Atom<unknown>) => {
  const value = get(query);
  const registry = get.registry;
  const queued = queuedOf(registry.refresh);
  if (queued.has(query) && !isWaiting(value)) {
    // Deferred for the same reason as the refresh below.
    queueMicrotask(() => {
      if (!queued.has(query) || !isCached(registry, query)) return;
      // Another reader started a fetch first: what is queued now is newer and waits for it.
      if (isWaiting(registry.get(query))) return;
      queued.delete(query);
      registry.refresh(query);
    });
  }
  return value;
};

// Listens on the query, not in a reader: the reader that saw the change can unmount before the
// running read ends, and those still mounted need the next read too.
const readAgainOnceEnded = (registry: AtomRegistry.AtomRegistry, query: Atom.Atom<unknown>) => {
  const overtaken = lastReadOf(overtakenReads, registry);
  if (overtaken.get(query) === "owed") return;
  overtaken.set(query, "owed");
  const stop = registry.subscribe(query, (value) => {
    if (isWaiting(value)) return;
    stop();
    queueMicrotask(() => {
      if (!isCached(registry, query)) return;
      overtaken.set(query, "restarted");
      if (!isWaiting(registry.get(query))) registry.refresh(query);
    });
  });
};

const makeRevisionedFamily = (query: Atom.Atom<unknown>) =>
  Atom.family((key: string) => {
    const { revision, startedUnder, detail, subscription } = JSON.parse(key) as {
      readonly revision?: string | null;
      readonly startedUnder?: string;
      readonly detail?: string;
      readonly subscription?: boolean;
    };
    return Atom.readable(
      (get) => {
        const registry = get.registry;
        const overtaken = lastReadOf(overtakenReads, registry);
        // Only a node's first build compares: a node still mounted under the old
        // revision rebuilds when the query refetches, and must not refetch it again.
        if (Option.isNone(get.self())) {
          const revisions = lastReadOf(readRevisions, registry);
          // Nothing cached: the read below fetches fresh, which a refresh would only restart.
          const cached = isCached(registry, query);
          if (!cached) overtaken.delete(query);
          if (revision === undefined) {
            if (!cached && startedUnder !== undefined) revisions.set(query, startedUnder);
            return get(query);
          }
          const details = lastReadOf(readDetails, registry);
          const wasRevisioned = revisions.has(query);
          const stale = wasRevisioned
            ? revisions.get(query) !== revision ||
              (detail !== undefined && details.has(query) && details.get(query) !== detail)
            : // A reader without a revision may have cached it before the latest
              // workspace change.
              revision !== null || detail !== undefined;
          revisions.set(query, revision);
          if (detail !== undefined) details.set(query, detail);
          // A first read before its status loads: the status that arrives may be newer.
          else if (!details.has(query)) details.set(query, null);
          if (finishesFirst.has(query)) {
            const queued = queuedOf(registry.refresh);
            if (!cached) queued.delete(query);
            else if (stale) queued.add(query);
            return readQueued(get, query);
          }
          const value = get(query);
          if (stale && cached) {
            const wasWaiting = isWaiting(value);
            // An agent can change the workspace faster than a read ends, and a restart for each
            // change would never let one end. So only the first restarts: the read after it ends.
            if (wasWaiting && !subscription && overtaken.has(query)) {
              readAgainOnceEnded(registry, query);
              return value;
            }
            // Deferred: this builds while React renders, and a refresh would synchronously
            // re-render the query's other readers, which React rejects.
            queueMicrotask(() => {
              // No node, as after the registry is disposed: nothing cached to refetch.
              if (!isCached(registry, query)) return;
              // A fetch that began since, as another reader's refresh, reads the same workspace.
              if (!wasWaiting && isWaiting(registry.get(query))) return;
              // A query's first revisioned reader restarts it without a change having been seen.
              if (wasWaiting && wasRevisioned) overtaken.set(query, "restarted");
              registry.refresh(query);
            });
          }
          return value;
        }
        const value = readQueued(get, query);
        if (!isWaiting(value) && overtaken.get(query) === "restarted") overtaken.delete(query);
        return value;
      },
      // Refreshing the reader refetches the query it reads, which a queued refetch would repeat.
      (refresh) => {
        queuedOf(refresh).delete(query);
        refresh(query);
      },
    );
  });

// Held as long as the query lives, so one (query, revision) pair keeps one atom; an
// `Atom.family` would hold the inner family only weakly and could swap the atom under a reader.
const revisionedFamilies = new WeakMap<
  Atom.Atom<unknown>,
  ReturnType<typeof makeRevisionedFamily>
>();
const revisionedFamily = (query: Atom.Atom<unknown>) => {
  let family = revisionedFamilies.get(query);
  if (family === undefined) {
    family = makeRevisionedFamily(query);
    revisionedFamilies.set(query, family);
  }
  return family;
};

/**
 * Reads `query` under a workspace revision (latest mutation id), which its readers share; a
 * revision other than the last one read refetches a cached query. `undefined` reads without
 * taking part. `startedUnder` records a fetch such a read starts as read under that revision;
 * `detail` is one reader's own second revision, which the other readers neither see nor reset.
 */
export function revisionedQuery<A>(
  query: Atom.Atom<A>,
  revision: string | null | undefined,
  options: {
    readonly startedUnder?: string | undefined;
    readonly detail?: string;
    /** Never ends, so every change restarts it. */
    readonly subscription?: boolean;
  } = {},
): Atom.Atom<A> {
  if (revision === undefined && options.startedUnder === undefined) return query;
  return revisionedFamily(query)(JSON.stringify({ revision, ...options })) as Atom.Atom<A>;
}

/**
 * A `detail` for a working-tree diff read: a commit or checkout from the Git menu changes Git
 * status but not the workspace mutation id, so the Uncommitted list follows status as well.
 */
export const workingTreeStatusRevision = (status: VcsStatusResult | null | undefined) =>
  status
    ? JSON.stringify([
        status.refName,
        status.headSha,
        status.workingTree.insertions,
        status.workingTree.deletions,
        status.workingTree.filesOmitted === true
          ? (status.workingTree.filesDigest ?? status.workingTree.fileCount ?? 0)
          : status.workingTree.files.map((file) => [file.path, file.insertions, file.deletions]),
      ])
    : undefined;

/**
 * A `detail` for a branch-range diff read: a checkout or pull outside a turn changes Git status
 * but not the workspace mutation id. Every reader of that query passes the same detail.
 */
export const branchChangesStatusRevision = (status: VcsStatusResult | null | undefined) =>
  status
    ? JSON.stringify([
        workingTreeStatusRevision(status),
        status.branchChanges?.baseRef,
        status.branchChanges?.insertions,
        status.branchChanges?.deletions,
      ])
    : undefined;
