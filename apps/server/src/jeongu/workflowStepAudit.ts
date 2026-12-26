import { WorkflowEnforcementTier, type WorkflowReviewCheck } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type Family, familyOf } from "../orchestration-v2/ProposalGate.ts";

export type WorkflowStepAuditRole = "maker" | "critic" | "cli";

export interface WorkflowStepAuditRecord {
  readonly runId: string;
  readonly stepName: string;
  readonly role: WorkflowStepAuditRole;
  readonly executedModel: string | null;
  readonly executedDriver?: string | null;
  readonly enforcementTier?: WorkflowEnforcementTier | null;
  readonly checkedRevisionHash?: string | null;
  readonly mutatedDuringCheck?: boolean;
  readonly executedFamily: Family | null;
  readonly excludedFamily: string | null;
  readonly readOnly: boolean;
  readonly threadInherited: boolean;
  readonly structuredVerdictJson: string | null;
  readonly exitCode: number | null;
}

type AuditRow = {
  readonly run_id: string;
  readonly step_name: string;
  readonly role: string;
  readonly executed_model: string | null;
  readonly executed_driver: string | null;
  readonly enforcement_tier: string | null;
  readonly checked_revision_hash: string | null;
  readonly mutated_during_check: number | bigint;
  readonly executed_family: string | null;
  readonly excluded_family: string | null;
  readonly read_only: number | bigint;
  readonly thread_inherited: number | bigint;
  readonly structured_verdict_json: string | null;
  readonly exit_code: number | bigint | null;
};

const canonicalFamily = (value: string | null | undefined): Family | null =>
  value ? familyOf(value, null, value) : null;

export interface StructuredCriticVerdict {
  readonly verdict: "pass" | "warn" | "fail";
  readonly summary: string;
}

export function parseStructuredCriticVerdict(json: string | null): StructuredCriticVerdict | null {
  if (!json?.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !keys.includes("verdict") || !keys.includes("summary")) return null;
  const { verdict, summary } = obj;
  if (
    (verdict !== "pass" && verdict !== "warn" && verdict !== "fail") ||
    typeof summary !== "string" ||
    !summary.trim()
  ) {
    return null;
  }
  return { verdict, summary };
}

/** Derives non-spoofable provenance/status from persisted `jeongu_workflow_step_audit` rows. */
export function resolveReviewCheckProvenance(
  check: WorkflowReviewCheck,
  audits: ReadonlyArray<WorkflowStepAuditRecord>,
  producerSteps?: ReadonlyArray<string>,
  displayedRevisionHash?: string,
) {
  const stepName = check.stepName?.trim();
  const row = stepName ? audits.find((entry) => entry.stepName === stepName) : undefined;
  const critic = row?.role === "critic" ? row : undefined;
  const checkedRevisionHash =
    displayedRevisionHash && !row?.mutatedDuringCheck
      ? row?.checkedRevisionHash || undefined
      : undefined;
  const evidence = {
    freshThread: critic && !critic.threadInherited ? true : undefined,
    enforcementTier: row?.role === "cli" ? undefined : (critic?.enforcementTier ?? "unknown"),
    checkedRevisionHash,
    coverage: !checkedRevisionHash
      ? "unknown"
      : checkedRevisionHash === displayedRevisionHash
        ? "current"
        : "earlier_version",
  } as const;
  const selfClaim = { ...evidence, provenance: "self_claim" as const, status: check.status };
  if (row === undefined) return selfClaim;
  if (row.role === "cli") {
    // The server ran it, or knows why it could not. Only an exit code of its own can say "pass".
    const passed = row.exitCode === 0 && row.mutatedDuringCheck !== true;
    const unfinished = row.exitCode === null && check.status === "warn";
    return {
      ...evidence,
      provenance: "cli",
      status: passed ? "pass" : unfinished ? "warn" : "fail",
    } as const;
  }
  if (row.role !== "critic" || !row.readOnly || row.threadInherited) return selfClaim;
  const criticFamily = canonicalFamily(row.executedFamily);
  const verdict = parseStructuredCriticVerdict(row.structuredVerdictJson);
  if (criticFamily === null || verdict === null) return selfClaim;

  const byName = new Map(audits.map((entry) => [entry.stepName, entry]));
  // `producerSteps` only adds to recorded same-run Maker steps and never narrows them.
  const makers = audits.filter((entry) => entry.role === "maker");
  const seen = new Set(makers.map((entry) => entry.stepName));
  for (const name of producerSteps ?? []) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    const extra = byName.get(trimmed);
    if (extra === undefined) return selfClaim;
    seen.add(trimmed);
    makers.push(extra);
  }
  if (makers.length === 0) return selfClaim;
  for (const maker of makers) {
    const family = canonicalFamily(maker.executedFamily);
    if (family === null || family === criticFamily) return selfClaim;
  }
  return { ...evidence, provenance: "blind_critic", status: verdict.verdict } as const;
}

const isTier = Schema.is(WorkflowEnforcementTier);
const toRecord = (row: AuditRow): WorkflowStepAuditRecord => ({
  runId: row.run_id,
  stepName: row.step_name,
  role: row.role === "cli" || row.role === "critic" ? row.role : "maker",
  executedModel: row.executed_model,
  executedDriver: row.executed_driver,
  enforcementTier: isTier(row.enforcement_tier) ? row.enforcement_tier : null,
  checkedRevisionHash: row.checked_revision_hash,
  mutatedDuringCheck: Number(row.mutated_during_check) !== 0,
  executedFamily: canonicalFamily(row.executed_family),
  excludedFamily: row.excluded_family,
  readOnly: Number(row.read_only) === 1,
  threadInherited: Number(row.thread_inherited) === 1,
  structuredVerdictJson: row.structured_verdict_json,
  exitCode: row.exit_code === null ? null : Number(row.exit_code),
});

export class WorkflowStepAuditError extends Schema.TaggedError<WorkflowStepAuditError>()(
  "WorkflowStepAuditError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const mapErr = Effect.mapError(
    (cause: { readonly message: string }) => new WorkflowStepAuditError({ reason: cause.message }),
  );
  return {
    record: Effect.fn("WorkflowStepAuditStore.record")(function* (entry: WorkflowStepAuditRecord) {
      const recordedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO jeongu_workflow_step_audit (
          run_id, step_name, role, executed_model, executed_family, excluded_family,
          executed_driver, enforcement_tier, checked_revision_hash, mutated_during_check,
          read_only, thread_inherited, structured_verdict_json, exit_code, recorded_at
        ) VALUES (
          ${entry.runId}, ${entry.stepName}, ${entry.role}, ${entry.executedModel},
          ${entry.executedFamily}, ${entry.excludedFamily}, ${entry.executedDriver ?? null},
          ${entry.enforcementTier ?? null}, ${entry.checkedRevisionHash ?? null},
          ${entry.mutatedDuringCheck ? 1 : 0}, ${entry.readOnly ? 1 : 0},
          ${entry.threadInherited ? 1 : 0}, ${entry.structuredVerdictJson}, ${entry.exitCode},
          ${recordedAt}
        )
        ON CONFLICT (run_id, step_name) DO UPDATE SET
          role = excluded.role, executed_model = excluded.executed_model,
          executed_driver = excluded.executed_driver, enforcement_tier = excluded.enforcement_tier,
          checked_revision_hash = excluded.checked_revision_hash,
          mutated_during_check = excluded.mutated_during_check,
          executed_family = excluded.executed_family, excluded_family = excluded.excluded_family,
          read_only = excluded.read_only, thread_inherited = excluded.thread_inherited,
          structured_verdict_json = excluded.structured_verdict_json,
          exit_code = excluded.exit_code, recorded_at = excluded.recorded_at
      `.pipe(mapErr);
    }),
    listForRun: Effect.fn("WorkflowStepAuditStore.listForRun")(function* (runId: string) {
      const rows = yield* sql<AuditRow>`
        SELECT run_id, step_name, role, executed_model, executed_family, excluded_family,
               executed_driver, enforcement_tier, checked_revision_hash, mutated_during_check,
               read_only, thread_inherited, structured_verdict_json, exit_code
        FROM jeongu_workflow_step_audit WHERE run_id = ${runId} ORDER BY rowid ASC
      `.pipe(mapErr);
      return rows.map(toRecord);
    }),
  };
});

type Store = Effect.Success<typeof makeStore>;
export class WorkflowStepAuditStore extends Context.Service<WorkflowStepAuditStore, Store>()(
  "t3/jeongu/workflowStepAudit/WorkflowStepAuditStore",
) {
  static readonly layer = Layer.effect(WorkflowStepAuditStore, makeStore);
}
