import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

import {
  workEvidence,
  type WorkAttempt,
  type WorkNode,
  type WorkPhase,
  type WorkRelation,
  type WorkStatus,
} from "./graph.ts";
import type { WorkPressure } from "./measures.ts";
import type { WorkReading } from "./monitor.ts";
import type { RunDiagnosticsOutcome, RunDiagnosticsWorkflowStep } from "./runDiagnostics.ts";
import type { WorkWaitReason } from "./threadWork.ts";

const WORK_PHASE_LABELS: Readonly<Record<WorkPhase, string>> = {
  queued: msg("Queued"),
  held: msg("Held in queue"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  paused: msg("Paused"),
  parked: msg("Parked"),
  retrying: msg("Retrying"),
  completed: msg("Reported done"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Rolled back"),
  unknown: msg("State unknown"),
};

export const WORK_RELATION_LABELS: Readonly<Record<WorkRelation, string>> = {
  lead: msg("Lead"),
  delegated: msg("Delegated"),
  invoked: msg("Invoked by the provider"),
  forked: msg("Forked"),
  handed_off: msg("Handed off"),
  workflow_step: msg("Workflow step"),
  unlinked: msg("No recorded parent"),
};

const WORK_WAIT_LABELS: Readonly<Record<WorkWaitReason, string>> = {
  queue: msg("Waiting in the queue"),
  held: msg("Held in the queue"),
  starting: msg("Starting"),
  approval: msg("Waiting for your approval"),
  answer: msg("Waiting for your answer"),
  agents: msg("Waiting for other agents"),
  background: msg("Waiting for background work"),
  retry: msg("Waiting to retry"),
  usage_limit: msg("Waiting for the usage limit to reset"),
  parked: msg("Parked until it is woken"),
  checkpoint: msg("Saving a checkpoint"),
};

export const WORK_ATTEMPT_LABELS: Readonly<Record<WorkAttempt["status"], string>> = {
  pending: msg("Not started"),
  running: msg("Running"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  superseded: msg("Superseded"),
};

export const WORK_FAILURE_CLASS_LABELS: Readonly<
  Record<NonNullable<WorkNode["failureClass"]>, string>
> = {
  usage_limit: msg("Usage limit"),
  provider_error: msg("Provider error"),
  transport_error: msg("Connection error"),
  permission_error: msg("Permission refused"),
  validation_error: msg("Rejected request"),
  unknown: msg("Unknown category"),
};

/** A write that saved nothing. None of these says how the agent did. */
export const RUN_DIAGNOSTICS_OUTCOME_LABELS: Readonly<Record<RunDiagnosticsOutcome, string>> = {
  skipped: msg("Write skipped"),
  failed: msg("Write failed"),
  rolled_back: msg("Write rolled back"),
  indeterminate: msg("Write outcome unknown"),
};

export const RUN_DIAGNOSTICS_STATUS_LABELS: Readonly<
  Record<OrchestrationV2RunStatus | WorkAttempt["status"], string>
> = {
  preparing: msg("Preparing"),
  queued: msg("Queued"),
  starting: msg("Starting"),
  pending: msg("Not started"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Rolled back"),
  superseded: msg("Superseded"),
};

export const RUN_DIAGNOSTICS_GAP_LABELS: Readonly<
  Record<RunDiagnosticsWorkflowStep["gaps"][number], string>
> = {
  linked_environment: msg("It ran on a linked computer. Open its thread there."),
  missing_link: msg("It has no recorded run that this server can still verify."),
  no_agent_run: msg("It is not an agent step, so it never had a run of its own."),
  truncated: msg("More runs are recorded than are shown."),
};

export function workStatusCount(status: WorkStatus, count: number, resolve: M = mSource): string {
  const label = (): Msg | string => {
    switch (status) {
      case "question":
        return msg`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`;
      case "failure":
        return msg`${{ count }} failed`;
      case "gap":
        return msg`${plural({ count }, { one: part`${{ count }} gap`, other: part`${{ count }} gaps` })}`;
      case "pending":
        return msg`${{ count }} pending`;
      case "unchecked":
        return msg`${{ count }} no check`;
      case "passed":
        return msg`${{ count }} passed`;
    }
  };
  return resolve(label());
}

/** Whole minutes, then hours: a monitoring age is never more exact than that. */
export function workAge(ms: number, resolve: M = mSource): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return resolve(msg`${{ minutes }} min`);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? resolve(msg`${{ hours }} h`)
    : resolve(msg`${{ hours }} h ${{ minutes: rest }} min`);
}

/**
 * What the node is doing or said it did, then its evidence, kept apart: "Reported done · Check
 * failed". Only an agent reports; a step that ended is simply completed.
 */
export function workStateLabel(node: WorkNode, resolve: M = mSource): string {
  const evidence = workEvidence(node);
  const check =
    evidence.kind === "failed"
      ? resolve(msg("Check failed"))
      : evidence.kind === "passed"
        ? resolve(
            msg`${{ check: evidence.check.label }} passed · ${{ scope: evidence.check.scope }}`,
          )
        : evidence.kind === "unchecked"
          ? resolve(msg("No check recorded"))
          : null;
  const state =
    node.phase === "completed" && node.kind !== "agent"
      ? msg("Completed")
      : WORK_PHASE_LABELS[node.phase];
  return check === null ? resolve(state) : `${resolve(state)} · ${check}`;
}

export interface WorkReadingLabel {
  readonly text: string;
  /** Something to notice, rather than the ordinary state of the work. */
  readonly notable: boolean;
}

export function workReadingLabel(
  reading: WorkReading,
  hostNowMs: number,
  formatTime: (atMs: number) => string,
  resolve: M = mSource,
): WorkReadingLabel | null {
  const age = (sinceMs: number) => workAge(hostNowMs - sinceMs, resolve);
  const notable = (label: Msg | string) => ({ text: resolve(label), notable: true });
  const plain = (label: Msg | string) => ({ text: resolve(label), notable: false });
  switch (reading.kind) {
    case "settled":
      return null;
    case "waiting": {
      const reason = resolve(WORK_WAIT_LABELS[reading.wait.reason]);
      return reading.wait.untilMs === null
        ? plain(reason)
        : plain(msg`${{ reason }} · until ${{ time: formatTime(reading.wait.untilMs) }}`);
    }
    case "recent":
      return plain(msg`Last change ${{ age: age(reading.sinceMs) }} ago`);
    case "quiet":
      return notable(msg`No recorded change for ${{ age: age(reading.sinceMs) }}`);
    case "command": {
      const label = msg`Command running ${{ age: age(reading.sinceMs) }} · Live output not checked`;
      return reading.long ? notable(label) : plain(label);
    }
    case "output":
      return plain(msg`Watching live output · ${{ age: age(reading.sinceMs) }} since the last`);
    case "output_quiet":
      return notable(msg`No new output seen for ${{ age: age(reading.sinceMs) }}`);
    case "uncertain":
      return notable(
        reading.lastTrustedMs === null
          ? msg("Updates uncertain")
          : msg`Updates uncertain · Last trusted ${{ time: formatTime(reading.lastTrustedMs) }}`,
      );
    case "snapshot":
      return plain(
        msg`Snapshot only · Last thread update ${{ time: formatTime(reading.updatedAtMs) }} · Open to check`,
      );
    case "parent_only":
      return plain(msg("Recorded only by the agent that started it"));
    case "unknown":
      return plain(msg("Not loaded · Current state unknown"));
  }
}

const PRESSURE_LEVELS = {
  none: msg("No pressure"),
  elevated: msg("Elevated"),
  severe: msg("Severe"),
} as const;

export function workPressureLabel(pressure: WorkPressure, resolve: M = mSource): string {
  switch (pressure.kind) {
    case "measured":
      return resolve(PRESSURE_LEVELS[pressure.level]);
    case "not_measured":
      return resolve(msg("Pressure not measured"));
    case "unknown":
      return resolve(msg("Unknown"));
  }
}
