import type {
  EnvironmentId,
  OrchestrationV2ProviderFailureClass,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

/**
 * One exact run, attempt or workflow step attempt on its own server. There is no way to name a
 * trace, a path or "the latest run": a lookup that would have to guess is not offered.
 */
export type RunDiagnosticsTarget =
  | {
      readonly kind: "run";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }
  | {
      readonly kind: "attempt";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
    }
  | {
      readonly kind: "workflow_step";
      readonly environmentId: EnvironmentId;
      readonly workflowRunId: string;
      readonly step: string;
      readonly stepAttempt: number;
    };

/** What the server did with one write. It says nothing about whether the agent succeeded. */
export type RunDiagnosticsWrite =
  | "committed"
  | "skipped"
  | "failed"
  | "rolled_back"
  | "indeterminate";

export interface RunDiagnosticsRecord {
  readonly id: string;
  readonly attemptId: RunAttemptId | null;
  /** The server operation, such as `run.updated`. */
  readonly operation: string;
  /** The lifecycle state a committed event recorded; null when none was saved. */
  readonly recordedState: string | null;
  readonly write: RunDiagnosticsWrite;
  readonly atMs: number;
  readonly durationMs: number | null;
  /** Null for a committed change whose trace link was lost: "Committed · Trace unavailable". */
  readonly trace: { readonly traceId: string; readonly spanId: string } | null;
}

export interface RunDiagnosticsPage {
  readonly target: RunDiagnosticsTarget;
  readonly checkedAtMs: number;
  /** Current state from the server's projection, not from the newest retained record. */
  readonly state: string | null;
  readonly failureClass: OrchestrationV2ProviderFailureClass | null;
  readonly records: ReadonlyArray<RunDiagnosticsRecord>;
  readonly coverage: "complete" | "partial" | "unavailable";
  /** Set only when the server established why something is missing. */
  readonly coverageReason: string | null;
  readonly truncated: boolean;
  /** Opaque, and valid only for this same target. */
  readonly earlierCursor: string | null;
}

export type RunDiagnosticsReply =
  | { readonly kind: "page"; readonly page: RunDiagnosticsPage }
  | { readonly kind: "upgrade_required" }
  | { readonly kind: "disconnected" }
  /** Missing, mismatched and not permitted look the same. */
  | { readonly kind: "unavailable" };

/**
 * `hidden` when either permission is absent: the viewer gets no control and no hint. The other two
 * need both `orchestration:read` and `diagnostics:read` on that environment.
 */
export type RunDiagnosticsAvailability = "ready" | "upgrade_required" | "hidden";

/** The one seam to the server's scoped, read-only query. */
export interface RunDiagnosticsLookupClient {
  readonly availability: (environmentId: EnvironmentId) => RunDiagnosticsAvailability;
  /** One request. It must not retry, cache to disk, log its arguments or read through a peer. */
  readonly lookup: (
    request: { readonly target: RunDiagnosticsTarget; readonly cursor?: string },
    signal: AbortSignal,
  ) => Promise<RunDiagnosticsReply>;
}

/** For a build with no query yet: an authorized viewer is told, and nothing is sent. */
export const NO_RUN_DIAGNOSTICS: RunDiagnosticsLookupClient = {
  availability: () => "upgrade_required",
  lookup: () => Promise.resolve({ kind: "upgrade_required" }),
};

export const runDiagnosticsTargetKey = (target: RunDiagnosticsTarget): string =>
  JSON.stringify(
    target.kind === "workflow_step"
      ? [target.kind, target.environmentId, target.workflowRunId, target.step, target.stepAttempt]
      : [
          target.kind,
          target.environmentId,
          target.threadId,
          target.runId,
          target.kind === "attempt" ? target.attemptId : null,
        ],
  );

export type RunDiagnosticsView =
  | { readonly kind: "idle" }
  | {
      readonly kind: "loading";
      readonly targetKey: string;
      readonly shown: RunDiagnosticsPage | null;
    }
  | { readonly kind: "page"; readonly targetKey: string; readonly page: RunDiagnosticsPage }
  | {
      readonly kind: "upgrade_required" | "disconnected" | "unavailable";
      readonly targetKey: string;
    };

const IDLE: RunDiagnosticsView = { kind: "idle" };

/**
 * One inspector's lookups. Nothing is sent until `check`, and a selection, permission or connection
 * change calls `clear`, after which a late reply is dropped rather than shown under the wrong run.
 */
export function createRunDiagnosticsLookup(client: RunDiagnosticsLookupClient) {
  let view: RunDiagnosticsView = IDLE;
  let running: AbortController | null = null;
  const listeners = new Set<() => void>();

  const show = (next: RunDiagnosticsView) => {
    if (next === view) return;
    view = next;
    for (const listener of listeners) listener();
  };

  const clear = () => {
    running?.abort();
    running = null;
    show(IDLE);
  };

  const read = async (target: RunDiagnosticsTarget, earlier: RunDiagnosticsPage | null) => {
    const availability = client.availability(target.environmentId);
    if (availability === "hidden") return clear();
    running?.abort();
    const targetKey = runDiagnosticsTargetKey(target);
    if (availability === "upgrade_required") {
      running = null;
      return show({ kind: "upgrade_required", targetKey });
    }
    const controller = new AbortController();
    running = controller;
    show({ kind: "loading", targetKey, shown: earlier });
    const cursor = earlier?.earlierCursor;
    const reply = await client
      .lookup({ target, ...(cursor == null ? {} : { cursor }) }, controller.signal)
      .catch((): RunDiagnosticsReply => ({ kind: "unavailable" }));
    if (running !== controller) return;
    running = null;
    if (reply.kind !== "page") return show({ kind: reply.kind, targetKey });
    // A reply that names another target is not this one's evidence, whatever it holds.
    if (runDiagnosticsTargetKey(reply.page.target) !== targetKey) {
      return show({ kind: "unavailable", targetKey });
    }
    show({
      kind: "page",
      targetKey,
      page:
        earlier === null
          ? reply.page
          : { ...reply.page, records: [...earlier.records, ...reply.page.records] },
    });
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => view,
    /** The viewer asked, or asked again: a fresh snapshot of exactly `target`. */
    check: (target: RunDiagnosticsTarget) => read(target, null),
    /** The viewer asked for the entries before those shown. */
    loadEarlier: () =>
      view.kind === "page" && view.page.earlierCursor !== null
        ? read(view.page.target, view.page)
        : Promise.resolve(),
    clear,
  };
}

export type RunDiagnosticsLookup = ReturnType<typeof createRunDiagnosticsLookup>;
