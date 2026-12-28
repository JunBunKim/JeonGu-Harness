import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { RunId, type ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  JeonguModeError,
  type JeonguGovernanceMode,
  type JeonguModeSetInput,
  type JeonguModeState,
} from "@t3tools/contracts/jeonguMode";
import type {
  OrchestrationV2Actor,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { isInterrogateMode } from "./interrogatePolicy.ts";

const JEONGU_MODES_DB_FILENAME = "jeongu-modes.sqlite";
export const JEONGU_INTERROGATE_STATE_FILENAME = "jeongu-interrogate-state.json";

export const INTERROGATE_DIRECTIVE =
  "[JeonGu mode: Interrogate] Ask clarifying questions and propose a concrete plan; do not edit or execute until the user switches mode.";
export const GUARDED_DIRECTIVE =
  "[JeonGu mode: Guarded] Non-small proposals and owner decisions require cross-family delegate_task `proposalReview`, then t3_propose.";
export const DIRECT_DIRECTIVE =
  "[JeonGu mode: Direct] User clicked Direct: execute directly without proposalReview/cross-review/t3_propose ceremony; keep Fixed Safety Floor and deterministic checks.";

interface JeonguModeRow {
  readonly stickyGovernance: JeonguGovernanceMode;
  readonly oneShotGovernance: JeonguGovernanceMode | null;
  readonly oneShotRunId: RunId | null;
  readonly interrogate: boolean;
}

export const DEFAULT_JEONGU_MODE_ROW: JeonguModeRow = {
  stickyGovernance: "guarded",
  oneShotGovernance: null,
  oneShotRunId: null,
  interrogate: false,
};

export interface JeonguTurnProvenance {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly notification?: unknown;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: unknown;
  readonly restartContinuationOfRunId?: RunId | undefined;
  readonly usageLimitContinuationOfRunId?: RunId | undefined;
  readonly relationshipToParent?:
    | OrchestrationV2AppThreadLineage["relationshipToParent"]
    | undefined;
}

interface ResolvedTurnGovernance {
  readonly effectiveGovernance: JeonguGovernanceMode;
  readonly consumedOneShot: boolean;
  readonly nextOneShotGovernance: JeonguGovernanceMode | null;
  readonly nextOneShotRunId: RunId | null;
  readonly directive: string;
}

export const isHumanComposerTurn = (provenance: JeonguTurnProvenance): boolean =>
  provenance.createdBy === "user" &&
  provenance.creationSource !== "mcp" &&
  provenance.scheduledTaskId === undefined &&
  provenance.notification === undefined &&
  provenance.senderThreadId === undefined &&
  provenance.linkedSender === undefined &&
  provenance.restartContinuationOfRunId === undefined &&
  provenance.usageLimitContinuationOfRunId === undefined &&
  provenance.relationshipToParent !== "subagent";

const directiveFor = (governance: JeonguGovernanceMode): string =>
  governance === "direct" ? DIRECT_DIRECTIVE : GUARDED_DIRECTIVE;

export const resolveTurnGovernance = (
  row: JeonguModeRow,
  provenance: JeonguTurnProvenance,
  interactionMode: ProviderInteractionMode,
  slashCommand: boolean,
  runId: RunId,
): ResolvedTurnGovernance => {
  if (interactionMode === "plan") {
    return {
      effectiveGovernance: "guarded",
      consumedOneShot: false,
      nextOneShotGovernance: row.oneShotGovernance,
      nextOneShotRunId: row.oneShotRunId,
      directive: slashCommand ? "" : INTERROGATE_DIRECTIVE,
    };
  }
  if (!isHumanComposerTurn(provenance) || slashCommand) {
    return {
      effectiveGovernance: "guarded",
      consumedOneShot: false,
      nextOneShotGovernance: row.oneShotGovernance,
      nextOneShotRunId: row.oneShotRunId,
      directive: slashCommand ? "" : GUARDED_DIRECTIVE,
    };
  }
  if (row.oneShotGovernance !== null && row.oneShotRunId === null) {
    return {
      effectiveGovernance: row.oneShotGovernance,
      consumedOneShot: true,
      nextOneShotGovernance: row.oneShotGovernance,
      nextOneShotRunId: runId,
      directive: directiveFor(row.oneShotGovernance),
    };
  }
  if (row.oneShotGovernance !== null && row.oneShotRunId === runId) {
    return {
      effectiveGovernance: row.oneShotGovernance,
      consumedOneShot: false,
      nextOneShotGovernance: row.oneShotGovernance,
      nextOneShotRunId: row.oneShotRunId,
      directive: directiveFor(row.oneShotGovernance),
    };
  }
  return {
    effectiveGovernance: row.stickyGovernance,
    consumedOneShot: false,
    nextOneShotGovernance: null,
    nextOneShotRunId: null,
    directive: directiveFor(row.stickyGovernance),
  };
};

interface ThreadModeDbRow {
  readonly sticky_governance: string;
  readonly one_shot_governance: string | null;
  readonly one_shot_run_id: string | null;
  readonly interrogate: number;
}

const parseGovernance = (value: string | null | undefined): JeonguGovernanceMode =>
  value === "direct" ? "direct" : "guarded";

const decodeRow = (row: ThreadModeDbRow | undefined): JeonguModeRow =>
  row === undefined
    ? DEFAULT_JEONGU_MODE_ROW
    : {
        stickyGovernance: parseGovernance(row.sticky_governance),
        oneShotGovernance:
          row.one_shot_governance === null ? null : parseGovernance(row.one_shot_governance),
        oneShotRunId: row.one_shot_run_id === null ? null : RunId.make(row.one_shot_run_id),
        interrogate: row.interrogate === 1,
      };

const toPublicState = (threadId: ThreadId, row: JeonguModeRow): JeonguModeState => ({
  threadId,
  stickyGovernance: row.stickyGovernance,
  oneShotGovernance: row.oneShotRunId === null ? row.oneShotGovernance : null,
  interrogate: row.interrogate,
});

interface PrepareTurnInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly provenance: JeonguTurnProvenance;
  readonly interactionMode: ProviderInteractionMode;
  readonly slashCommand: boolean;
}

interface PrepareTurnResult {
  readonly effectiveGovernance: JeonguGovernanceMode;
  readonly consumedOneShot: boolean;
  readonly directive: string;
}

export class JeonGuModeStore extends Context.Service<
  JeonGuModeStore,
  {
    readonly get: (threadId: ThreadId) => Effect.Effect<JeonguModeState, JeonguModeError>;
    readonly set: (input: JeonguModeSetInput) => Effect.Effect<JeonguModeState, JeonguModeError>;
    readonly prepareTurn: (
      input: PrepareTurnInput,
    ) => Effect.Effect<PrepareTurnResult, JeonguModeError>;
    /** Saves whether the thread is read-only, repairing the file Antigravity's guard reads. */
    readonly recordInterrogate: (input: {
      readonly threadId: ThreadId;
      readonly interrogate: boolean;
    }) => Effect.Effect<void, JeonguModeError>;
  }
>()("t3/jeongu/JeonGuModeStore") {}

export class InterrogateUnconfirmedError extends Schema.TaggedError<InterrogateUnconfirmedError>()(
  "InterrogateUnconfirmedError",
  { threadId: ThreadId, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Interrogate mode could not be saved for thread ${this.threadId}.`;
  }
}

/**
 * Call before launching or prompting a provider. Only Antigravity depends on the saved mode for
 * read-only, so other drivers pass. A failed save in any other mode can only leave edits blocked.
 */
export const confirmInterrogate = Effect.fn("JeonGuModeStore.confirmInterrogate")(function* (
  store: Option.Option<Pick<JeonGuModeStore["Service"], "recordInterrogate">>,
  input: {
    readonly threadId: ThreadId;
    readonly driver: ProviderDriverKind;
    readonly interactionMode: ProviderInteractionMode;
  },
) {
  if (input.driver !== "antigravity") return;
  const { threadId } = input;
  const interrogate = isInterrogateMode(input.interactionMode);
  if (Option.isNone(store)) {
    if (interrogate) return yield* new InterrogateUnconfirmedError({ threadId });
    return;
  }
  yield* store.value.recordInterrogate({ threadId, interrogate }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Could not save the thread's Interrogate mode", {
          threadId,
          interrogate,
          cause,
        }).pipe(
          Effect.andThen(
            interrogate
              ? Effect.fail(
                  new InterrogateUnconfirmedError({ threadId, cause: Cause.squash(cause) }),
                )
              : Effect.void,
          ),
        ),
    ),
  );
});

const toStoreError = (cause: unknown) => new JeonguModeError({ reason: "store_failed", cause });

const InterrogateStateFileSchema = Schema.Struct({
  threads: Schema.Record(Schema.String, Schema.Literal(true)),
});

const encodeInterrogateState = Schema.encodeEffect(
  Schema.fromJsonString(InterrogateStateFileSchema),
);

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;

  const interrogateStatePath = path.join(stateDir, JEONGU_INTERROGATE_STATE_FILENAME);

  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_modes (
      thread_id TEXT PRIMARY KEY,
      sticky_governance TEXT NOT NULL DEFAULT 'guarded',
      one_shot_governance TEXT,
      one_shot_run_id TEXT,
      interrogate INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  // Runs inside the caller's serialized transaction; outer method owns the span.
  const syncInterrogateState = Effect.fnUntraced(function* () {
    const activeRows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM thread_modes WHERE interrogate = 1 ORDER BY thread_id ASC
    `;
    const threads: Record<string, true> = {};
    for (const row of activeRows) {
      threads[row.thread_id] = true;
    }
    const payload = `${yield* encodeInterrogateState({ threads })}\n`;
    const saved = yield* fs
      .readFileString(interrogateStatePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (saved === payload) return;
    yield* writeFileStringAtomically({ filePath: interrogateStatePath, contents: payload }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  yield* sql
    .withTransaction(syncInterrogateState())
    .pipe(Effect.catchTags({ SchemaError: Effect.die }));

  // Shared helper inside traced service methods.
  const readRow = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<ThreadModeDbRow>`
      SELECT sticky_governance, one_shot_governance, one_shot_run_id, interrogate
      FROM thread_modes
      WHERE thread_id = ${threadId}
    `;
    return decodeRow(rows[0]);
  });

  // Shared helper inside traced service methods.
  const upsertRow = Effect.fnUntraced(function* (threadId: ThreadId, row: JeonguModeRow) {
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const interrogateInt = row.interrogate ? 1 : 0;
    yield* sql`
      INSERT INTO thread_modes (thread_id, sticky_governance, one_shot_governance, one_shot_run_id, interrogate, updated_at)
      VALUES (${threadId}, ${row.stickyGovernance}, ${row.oneShotGovernance}, ${row.oneShotRunId}, ${interrogateInt}, ${updatedAt})
      ON CONFLICT(thread_id) DO UPDATE SET
        sticky_governance = excluded.sticky_governance,
        one_shot_governance = excluded.one_shot_governance,
        one_shot_run_id = excluded.one_shot_run_id,
        interrogate = excluded.interrogate,
        updated_at = excluded.updated_at
    `;
  });

  const get = Effect.fn("JeonGuModeStore.get")(function* (threadId: ThreadId) {
    const row = yield* readRow(threadId).pipe(Effect.mapError(toStoreError));
    return toPublicState(threadId, row);
  });

  const set = Effect.fn("JeonGuModeStore.set")(function* (input: JeonguModeSetInput) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readRow(input.threadId);
          const next: JeonguModeRow = {
            stickyGovernance: input.stickyGovernance ?? current.stickyGovernance,
            oneShotGovernance:
              input.oneShotGovernance === undefined
                ? current.oneShotGovernance
                : input.oneShotGovernance,
            oneShotRunId: input.oneShotGovernance === undefined ? current.oneShotRunId : null,
            interrogate: current.interrogate,
          };
          yield* upsertRow(input.threadId, next);
          return toPublicState(input.threadId, next);
        }),
      )
      .pipe(Effect.mapError(toStoreError));
  });

  const prepareTurn = Effect.fn("JeonGuModeStore.prepareTurn")(function* (input: PrepareTurnInput) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readRow(input.threadId);
          const resolved = resolveTurnGovernance(
            current,
            input.provenance,
            input.interactionMode,
            input.slashCommand,
            input.runId,
          );
          const oneShotChanged =
            resolved.nextOneShotGovernance !== current.oneShotGovernance ||
            resolved.nextOneShotRunId !== current.oneShotRunId;
          if (oneShotChanged) {
            yield* upsertRow(input.threadId, {
              ...current,
              oneShotGovernance: resolved.nextOneShotGovernance,
              oneShotRunId: resolved.nextOneShotRunId,
            });
          }
          return {
            effectiveGovernance: resolved.effectiveGovernance,
            consumedOneShot: resolved.consumedOneShot,
            directive: resolved.directive,
          };
        }),
      )
      .pipe(Effect.mapError(toStoreError));
  });

  const recordInterrogate = Effect.fn("JeonGuModeStore.recordInterrogate")(function* (input: {
    readonly threadId: ThreadId;
    readonly interrogate: boolean;
  }) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readRow(input.threadId);
          if (current.interrogate !== input.interrogate) {
            yield* upsertRow(input.threadId, { ...current, interrogate: input.interrogate });
          }
          yield* syncInterrogateState();
        }),
      )
      .pipe(Effect.mapError(toStoreError));
  });

  return JeonGuModeStore.of({ get, set, prepareTurn, recordInterrogate });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, JEONGU_MODES_DB_FILENAME);
    return Layer.effect(JeonGuModeStore, make).pipe(
      Layer.provide(
        NodeSqliteClient.layer({
          filename: dbPath,
          spanAttributes: {
            "db.name": JEONGU_MODES_DB_FILENAME,
            "service.name": "t3code-server",
          },
        }),
      ),
    );
  }),
);
