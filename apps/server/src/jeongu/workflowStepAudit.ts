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
  readonly executed_family: string | null;
  readonly excluded_family: string | null;
  readonly read_only: number | bigint;
  readonly thread_inherited: number | bigint;
  readonly structured_verdict_json: string | null;
  readonly exit_code: number | bigint | null;
};

const canonicalFamily = (value: string | null | undefined): Family | null =>
  value ? familyOf(value, null, value) : null;

const toRecord = (row: AuditRow): WorkflowStepAuditRecord => ({
  runId: row.run_id,
  stepName: row.step_name,
  role: row.role === "cli" || row.role === "critic" ? row.role : "maker",
  executedModel: row.executed_model,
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
          read_only, thread_inherited, structured_verdict_json, exit_code, recorded_at
        ) VALUES (
          ${entry.runId}, ${entry.stepName}, ${entry.role}, ${entry.executedModel},
          ${entry.executedFamily}, ${entry.excludedFamily}, ${entry.readOnly ? 1 : 0},
          ${entry.threadInherited ? 1 : 0}, ${entry.structuredVerdictJson}, ${entry.exitCode},
          ${recordedAt}
        )
        ON CONFLICT (run_id, step_name) DO UPDATE SET
          role = excluded.role, executed_model = excluded.executed_model,
          executed_family = excluded.executed_family, excluded_family = excluded.excluded_family,
          read_only = excluded.read_only, thread_inherited = excluded.thread_inherited,
          structured_verdict_json = excluded.structured_verdict_json,
          exit_code = excluded.exit_code, recorded_at = excluded.recorded_at
      `.pipe(mapErr);
    }),
    listForRun: Effect.fn("WorkflowStepAuditStore.listForRun")(function* (runId: string) {
      const rows = yield* sql<AuditRow>`
        SELECT run_id, step_name, role, executed_model, executed_family, excluded_family,
               read_only, thread_inherited, structured_verdict_json, exit_code
        FROM jeongu_workflow_step_audit WHERE run_id = ${runId} ORDER BY recorded_at ASC, step_name ASC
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
