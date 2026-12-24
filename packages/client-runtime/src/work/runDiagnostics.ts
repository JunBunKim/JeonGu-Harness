import type {
  EnvironmentId,
  EventId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { RunDiagnosticsError } from "@t3tools/contracts/runDiagnostics";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  environmentSessionGenerationAtom,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import { currentWorkRun, type WorkAttempt, type WorkNode } from "./graph.ts";

/**
 * One exact run, attempt or workflow step attempt on its own server. There is no way to name a
 * trace, a path or "the latest run": a lookup that would have to guess is not offered.
 *
 * These types have the shape of the server's `diagnostics.getRunDiagnostics` input and result, so a
 * client passes both through unchanged.
 */
export type RunDiagnosticsTarget =
  | { readonly type: "run"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly type: "attempt";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
    }
  | {
      readonly type: "workflow_step";
      readonly workflowRunId: string;
      readonly step: string;
      readonly attempt: number;
    };

interface ChoiceBase {
  readonly key: string;
  /** The server that holds the evidence: a step's is its workflow's, wherever its agent ran. */
  readonly environmentId: EnvironmentId;
  readonly target: RunDiagnosticsTarget;
  /** Recorded as not started, which is not the same as having no evidence. */
  readonly notStarted: boolean;
  /** The one to offer first: the latest attempt known, else the run, else the step. */
  readonly preferred: boolean;
}

export type RunDiagnosticsChoice = ChoiceBase &
  (
    | {
        readonly kind: "attempt";
        readonly ordinal: number;
        readonly status: WorkAttempt["status"];
      }
    | { readonly kind: "run" }
    | { readonly kind: "step"; readonly attempt: number }
  );

export type ListedRunAttempt = Pick<WorkAttempt, "id" | "ordinal" | "status"> & {
  readonly started: boolean;
};

/**
 * Everything `node` names exactly enough to look up. `listed` stands in for the attempts of an
 * unopened agent, which only a page about its whole run has told.
 */
export function runDiagnosticsChoices(
  node: WorkNode,
  listed: ReadonlyArray<ListedRunAttempt> = [],
): ReadonlyArray<RunDiagnosticsChoice> {
  const choices: RunDiagnosticsChoice[] = [];
  const run = currentWorkRun(node);
  if (run !== undefined && node.target !== null) {
    const { environmentId, runId } = run;
    const { threadId } = node.target;
    const attempts =
      run.attempts?.map((attempt) => ({ ...attempt, started: attempt.startedAtMs !== null })) ??
      listed;
    const latest = run.attempts?.at(-1)?.id;
    for (const { id, ordinal, status, started } of attempts) {
      choices.push({
        kind: "attempt",
        key: id,
        environmentId,
        target: { type: "attempt", threadId, runId, attemptId: id },
        ordinal,
        status,
        notStarted: status === "pending" && !started,
        preferred: id === latest,
      });
    }
    choices.push({
      kind: "run",
      key: "run",
      environmentId,
      target: { type: "run", threadId, runId },
      notStarted: false,
      preferred: latest === undefined,
    });
  }
  if (node.workflowStep !== null) {
    const { environmentId, workflowRunId, step, attempt } = node.workflowStep;
    choices.push({
      kind: "step",
      key: "step",
      environmentId,
      target: { type: "workflow_step", workflowRunId, step, attempt },
      attempt,
      notStarted: false,
      preferred: choices.length === 0,
    });
  }
  return choices;
}

export interface RunDiagnosticsTrace {
  readonly traceId: string;
  readonly spanId: string;
  readonly durationMs: number;
  /** No trace file or exporter ever held this span, so nothing else can look it up. */
  readonly localOnly: boolean;
}

export type RunDiagnosticsOutcome = "skipped" | "failed" | "rolled_back" | "indeterminate";

export type RunDiagnosticsRecord =
  /** A change the server saved. It can be the one that records a failure. */
  | {
      readonly type: "committed";
      readonly eventId: EventId;
      readonly change: string;
      readonly attemptId: RunAttemptId | null;
      readonly status: OrchestrationV2RunStatus | WorkAttempt["status"] | null;
      readonly recordedAt: DateTime.Utc;
      /** Null when the change is saved but its trace detail is not available. */
      readonly trace: RunDiagnosticsTrace | null;
    }
  /** An operation that saved nothing. It says nothing about how the agent did. */
  | {
      readonly type: "uncommitted";
      readonly outcome: RunDiagnosticsOutcome;
      readonly operation: string;
      readonly attemptId: RunAttemptId | null;
      readonly recordedAt: DateTime.Utc;
      readonly trace: RunDiagnosticsTrace;
    };

export interface RunDiagnosticsPage {
  readonly type: "run";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId | null;
  readonly checkedAt: DateTime.Utc;
  /** Current state, which retained records alone cannot establish. */
  readonly run: { readonly status: OrchestrationV2RunStatus };
  /** Newest first. */
  readonly attempts: ReadonlyArray<{
    readonly id: RunAttemptId;
    readonly ordinal: number;
    readonly status: WorkAttempt["status"];
    readonly startedAt: DateTime.Utc | null;
  }>;
  readonly attemptsTruncated: boolean;
  /** Newest first. */
  readonly records: ReadonlyArray<RunDiagnosticsRecord>;
  /** Reaches earlier records of this same target; null on the last page. */
  readonly nextCursor: string | null;
  readonly coverage: {
    readonly history: "complete" | "partial" | "more";
    readonly traces: "complete" | "partial" | "unavailable";
    readonly tracesSince: DateTime.Utc | null;
    readonly unverifiedWithheld: boolean;
  };
}

/** The runs one step attempt recorded. Each is read by its own `run` target. */
export interface RunDiagnosticsWorkflowStep {
  readonly type: "workflow_step";
  readonly workflowRunId: string;
  readonly step: string;
  readonly attempt: number;
  readonly checkedAt: DateTime.Utc;
  readonly runs: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly status: OrchestrationV2RunStatus;
  }>;
  readonly gaps: ReadonlyArray<
    "linked_environment" | "missing_link" | "no_agent_run" | "truncated"
  >;
}

export type RunDiagnosticsResult = RunDiagnosticsPage | RunDiagnosticsWorkflowStep;

export type RunDiagnosticsReply =
  | { readonly kind: "result"; readonly result: RunDiagnosticsResult }
  | { readonly kind: "disconnected" }
  | { readonly kind: "timed_out" }
  /** Missing, mismatched and not permitted look the same. */
  | { readonly kind: "unavailable" };

/**
 * `hidden` when either permission is absent: the viewer gets no control and no hint. The other two
 * need both `orchestration:read` and `diagnostics:read` on that environment.
 */
export type RunDiagnosticsAvailability = "ready" | "upgrade_required" | "hidden";

/** Who answers for an environment now. A change of either field makes earlier answers stale. */
export interface RunDiagnosticsSessionAccess {
  readonly availability: RunDiagnosticsAvailability;
  /** Counts sessions, as one can replace another without ever reporting a disconnect. */
  readonly session: number;
}

/** The one seam to the server's scoped, read-only query. */
export interface RunDiagnosticsLookupClient {
  readonly availability: (environmentId: EnvironmentId) => RunDiagnosticsAvailability;
  /**
   * One request; ask only when `ready`. It must not retry, cache to disk, log its arguments or
   * read through a peer.
   */
  readonly lookup: (
    request: {
      readonly environmentId: EnvironmentId;
      readonly target: RunDiagnosticsTarget;
      readonly cursor?: string;
    },
    signal: AbortSignal,
  ) => Promise<RunDiagnosticsReply>;
}

const isRunDiagnosticsError = Schema.is(RunDiagnosticsError);
const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

const replyOf = (result: AtomCommandResult<RunDiagnosticsResult, unknown>): RunDiagnosticsReply => {
  if (result._tag === "Success") return { kind: "result", result: result.value };
  const error = squashAtomCommandFailure(result);
  if (isLostTransportCause(result.cause) || isEnvironmentRpcUnavailable(error)) {
    return { kind: "disconnected" };
  }
  return {
    kind: isRunDiagnosticsError(error) && error.reason === "timeout" ? "timed_out" : "unavailable",
  };
};

/** The server's query over a client's own connections, and whether each one offers it. */
export function createRunDiagnosticsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const read = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:jeongu:run-diagnostics",
    tag: WS_METHODS.diagnosticsGetRunDiagnostics,
  });
  const availabilityAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): RunDiagnosticsAvailability => {
      if (!get(read.permissionAtom(environmentId))) return "hidden";
      const config = get(serverConfigValueAtom(environmentId));
      return config?.environment.capabilities.runDiagnostics === true
        ? "ready"
        : "upgrade_required";
    }).pipe(Atom.withLabel(`run-diagnostics:availability:${environmentId}`)),
  );
  const accessAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): RunDiagnosticsSessionAccess => {
      if (environmentId === null) return { availability: "hidden", session: 0 };
      return {
        availability: get(availabilityAtom(environmentId)),
        session: get(environmentSessionGenerationAtom(runtime, environmentId)),
      };
    }).pipe(Atom.withLabel(`run-diagnostics:access:${environmentId}`)),
  );
  const lookupClient = (registry: AtomRegistry.AtomRegistry): RunDiagnosticsLookupClient => ({
    availability: (environmentId) => registry.get(availabilityAtom(environmentId)),
    lookup: async ({ environmentId, ...input }, signal) =>
      replyOf(
        await runAtomCommand(
          registry,
          read,
          { environmentId, input },
          { signal, reportFailure: false },
        ),
      ),
  });
  return { accessAtom, lookupClient };
}

const targetKey = (target: RunDiagnosticsTarget): string =>
  JSON.stringify(
    target.type === "workflow_step"
      ? [target.type, target.workflowRunId, target.step, target.attempt]
      : [
          target.type,
          target.threadId,
          target.runId,
          target.type === "attempt" ? target.attemptId : null,
        ],
  );

/** What a reply says it is about, as the target that would have asked for it. */
const answeredKey = (result: RunDiagnosticsResult): string =>
  targetKey(
    result.type === "workflow_step"
      ? result
      : result.attemptId === null
        ? { type: "run", threadId: result.threadId, runId: result.runId }
        : {
            type: "attempt",
            threadId: result.threadId,
            runId: result.runId,
            attemptId: result.attemptId,
          },
  );

export type RunDiagnosticsView =
  | { readonly kind: "idle" }
  /** `shown` stays on screen while the page before it loads. */
  | { readonly kind: "loading"; readonly shown: RunDiagnosticsPage | null }
  | { readonly kind: "result"; readonly result: RunDiagnosticsResult }
  | { readonly kind: "upgrade_required" | "disconnected" | "timed_out" | "unavailable" };

const IDLE: RunDiagnosticsView = { kind: "idle" };

/**
 * One inspector's lookups. Nothing is sent until `check`, and a selection, permission or connection
 * change calls `clear`, after which a late reply is dropped rather than shown under the wrong run.
 */
export function createRunDiagnosticsLookup(client: RunDiagnosticsLookupClient) {
  let view: RunDiagnosticsView = IDLE;
  let asked: {
    readonly environmentId: EnvironmentId;
    readonly target: RunDiagnosticsTarget;
  } | null = null;
  let running: AbortController | null = null;
  const listeners = new Set<() => void>();

  const show = (next: RunDiagnosticsView) => {
    if (next === view) return;
    view = next;
    for (const listener of listeners) listener();
  };

  const clear = () => {
    running?.abort();
    running = asked = null;
    show(IDLE);
  };

  const read = async (request: NonNullable<typeof asked>, earlier: RunDiagnosticsPage | null) => {
    const availability = client.availability(request.environmentId);
    if (availability === "hidden") return clear();
    running?.abort();
    asked = request;
    if (availability === "upgrade_required") {
      running = null;
      return show({ kind: "upgrade_required" });
    }
    const controller = new AbortController();
    running = controller;
    show({ kind: "loading", shown: earlier });
    const cursor = earlier?.nextCursor;
    const reply = await client
      .lookup({ ...request, ...(cursor == null ? {} : { cursor }) }, controller.signal)
      .catch((): RunDiagnosticsReply => ({ kind: "unavailable" }));
    if (running !== controller) return;
    running = null;
    if (reply.kind !== "result") return show({ kind: reply.kind });
    const { result } = reply;
    // A reply about anything else is not this selection's evidence, whatever it holds.
    if (answeredKey(result) !== targetKey(request.target)) return show({ kind: "unavailable" });
    show({
      kind: "result",
      result:
        earlier === null || result.type !== "run"
          ? result
          : { ...result, records: [...earlier.records, ...result.records] },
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
    /** Whether what is shown was asked about `target`. */
    isAbout: (target: RunDiagnosticsTarget) =>
      asked !== null && targetKey(asked.target) === targetKey(target),
    /** The viewer asked, or asked again: a fresh snapshot of exactly `target`. */
    check: (environmentId: EnvironmentId, target: RunDiagnosticsTarget) =>
      read({ environmentId, target }, null),
    /** The viewer asked for the entries before those shown. */
    loadEarlier: () =>
      asked !== null &&
      view.kind === "result" &&
      view.result.type === "run" &&
      view.result.nextCursor !== null
        ? read(asked, view.result)
        : Promise.resolve(),
    clear,
  };
}
