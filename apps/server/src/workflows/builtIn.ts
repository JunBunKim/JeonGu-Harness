// Workflows that ship inside the app. They have no file, and only the app's own code starts one.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILT_IN_TAG, END_STEP, END_TRIES, text, type WorkflowDefinition } from "./workflow.ts";
import { WorkflowInputError, type Workflows } from "./Workflows.ts";

export interface BuiltInWorkflow {
  /** Known before it loads, so no file can take the name. */
  readonly name: string;
  /** Every version a run may still be on. Called when one is first needed, not at startup. */
  readonly load: () => Promise<ReadonlyArray<WorkflowDefinition>>;
  /** The versions with an `onEnd`: a cancelled run still owed it needs its version loaded too. */
  readonly cleansUp: ReadonlyArray<number>;
}

export const botMissionBuiltIn: BuiltInWorkflow = {
  name: "jeongu-bot-mission",
  load: async () => [(await import("../jeongu/botMission.ts")).botMission],
  cleansUp: [1],
};

/** The built-in workflows of this app. */
export const builtInWorkflows: ReadonlyArray<BuiltInWorkflow> = [botMissionBuiltIn];

// Kept in this file, so a start can only carry it by going through `startBuiltIn`.
const startedByApp = Symbol("t3/workflows/startedByApp");
type StartOptions = Parameters<Workflows["Service"]["start"]>[2];
export type StartedByApp = typeof startedByApp;
export const isStartedByApp = (options: StartOptions) => options.by === startedByApp;

/** Start a built-in workflow. Nothing an agent, a client or a workflow file reaches may call this. */
export const startBuiltIn = (
  workflows: Workflows["Service"],
  workflow: BuiltInWorkflow,
  input: unknown,
  options: Pick<StartOptions, "idempotencyKey" | "reservedTags">,
) => workflows.start(workflow.name, input, { ...options, by: startedByApp });

/** What the engine asks before any start, whatever it came from. The runtime sets it. */
export const MayStart = Context.Reference<
  (name: string, options: StartOptions) => Effect.Effect<void, WorkflowInputError>
>("t3/workflows/builtIn/MayStart", { defaultValue: () => () => Effect.void });

export const loadBuiltIn = ({ name, load, cleansUp }: BuiltInWorkflow) =>
  Effect.tryPromise({
    try: async () => {
      const versions = await load();
      const other = versions.find((one) => one.name !== name);
      if (other !== undefined) {
        throw new Error(`it defines ${other.name}, a name not kept to the app.`);
      }
      if (versions.some((one) => (one.onEnd !== undefined) !== cleansUp.includes(one.version))) {
        throw new Error("its `cleansUp` must list the versions that have an `onEnd`.");
      }
      return versions.map((one) => ({ ...one, builtIn: true as const }));
    },
    catch: (cause) =>
      new WorkflowInputError({ problem: `${name} could not be loaded: ${text(cause)}`, cause }),
  });

/** Whether runs from before still need it, asked before there is an engine to tell. */
export const isStillNeeded = Effect.fn("builtIn.isStillNeeded")(
  function* (one: BuiltInWorkflow) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
    SELECT 1 FROM workflow_runs r
    LEFT JOIN workflow_steps s ON s.run_id = r.run_id AND s.name = ${END_STEP}
    WHERE r.workflow = ${one.name} AND r.engine_tag LIKE ${`%${BUILT_IN_TAG}`}
      AND (r.ended_at IS NULL OR (
        r.status = 'cancelled' AND ${sql.in("r.version", one.cleansUp)}
        AND (s.status IS NULL OR (s.status != 'completed' AND s.attempts < ${END_TRIES}))
      ))
    LIMIT 1
  `;
    return rows.length > 0;
  },
  Effect.orElseSucceed(() => true),
);
