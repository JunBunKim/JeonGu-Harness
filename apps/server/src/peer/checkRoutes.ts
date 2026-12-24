import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestratorMcpDelegateTaskInput,
  type RepositoryCheck,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const invalidCheck = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const encodeFingerprint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface Destination {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly linkedAt: string;
}

interface Decision {
  readonly fingerprint: string;
  readonly peer: string | null;
  readonly project: string | null;
  readonly linked_at: string | null;
  readonly task_id: string | null;
  readonly phase: string;
}

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Unable to verify the original check destination. Retry with the same clientRequestId.",
  });

// A remote launch can succeed even when its reply is lost. Choose a host before
// either launch and keep that choice across reconnects and provider sessions.
export const makeCheckRoutes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const choose = Effect.fn("CheckRoutes.choose")(function* (
    parent: ThreadId,
    request: string,
    input: OrchestratorMcpDelegateTaskInput & {
      readonly repositoryCheck: typeof RepositoryCheck.Type;
    },
    candidate: Effect.Effect<Destination | null, OrchestratorMcpFailure>,
    finished: (parent: ThreadId, task: NodeId) => Effect.Effect<boolean>,
  ) {
    const fingerprint = yield* encodeFingerprint([
      input.repositoryCheck,
      input.target,
      input.runtimeMode,
      input.interactionMode,
    ]).pipe(Effect.mapError(unavailable));
    const existing = sql<Decision>`
      SELECT fingerprint, peer, project, linked_at, task_id, phase FROM jeongu_check_routes
      WHERE parent = ${parent} AND request = ${request}
    `.pipe(
      Effect.mapError(unavailable),
      Effect.map((rows) => rows[0]),
    );
    let route = yield* existing;
    if (!route) {
      const target = yield* candidate;
      const peer = target?.environmentId ?? null;
      if (peer) {
        const [busy] = yield* sql<{ parent: string; task_id: string | null }>`
          SELECT parent, task_id FROM jeongu_check_routes WHERE active_peer = ${peer}
        `.pipe(Effect.mapError(unavailable));
        if (
          busy?.task_id &&
          (yield* finished(ThreadId.make(busy.parent), NodeId.make(busy.task_id)))
        ) {
          yield* sql`UPDATE jeongu_check_routes SET active_peer = NULL
            WHERE active_peer = ${peer} AND task_id = ${busy.task_id} AND parent = ${busy.parent}`.pipe(
            Effect.mapError(unavailable),
          );
        }
      }
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (target) {
              yield* sql`INSERT INTO jeongu_check_routes
            (parent, request, fingerprint, peer, project, linked_at, active_peer)
            VALUES (${parent}, ${request}, ${fingerprint}, ${peer}, ${target.projectId}, ${target.linkedAt}, ${peer})
            ON CONFLICT DO NOTHING`;
            }
            yield* sql`INSERT INTO jeongu_check_routes (parent, request, fingerprint)
          VALUES (${parent}, ${request}, ${fingerprint}) ON CONFLICT (parent, request) DO NOTHING`;
          }),
        )
        .pipe(Effect.mapError(unavailable));
      route = yield* existing;
    }
    if (!route) return yield* unavailable();
    if (route.fingerprint !== fingerprint)
      return yield* invalidCheck("That clientRequestId belongs to a different repository check.");
    if (route.phase === "refused")
      return yield* invalidCheck(
        "This repository check was refused before launch. Use a new request for a new check.",
      );
    if (route.peer === null) return null;
    if (!route.project || !route.linked_at) return yield* unavailable();
    return {
      environmentId: EnvironmentId.make(route.peer),
      projectId: ProjectId.make(route.project),
      linkedAt: route.linked_at,
      taskId: route.task_id === null ? null : NodeId.make(route.task_id),
    };
  });

  const sending = (parent: ThreadId, request: string) =>
    sql`UPDATE jeongu_check_routes SET phase = CASE WHEN phase = 'reserved' THEN 'sending' ELSE 'retry' END
      WHERE parent = ${parent} AND request = ${request} AND peer IS NOT NULL AND phase != 'refused' AND task_id IS NULL
      RETURNING phase`.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((rows) => (rows.length === 1 ? Effect.void : Effect.fail(unavailable()))),
    );

  // A refusal on a retry cannot rule out an earlier accepted launch with a lost response.
  const refuse = (parent: ThreadId, request: string, declined = false) =>
    sql`UPDATE jeongu_check_routes SET active_peer = NULL, phase = 'refused'
      WHERE parent = ${parent} AND request = ${request} AND peer IS NOT NULL AND task_id IS NULL
      AND phase = ${declined ? "sending" : "reserved"}`.pipe(
      Effect.mapError(unavailable),
      Effect.asVoid,
    );

  const attach = (parent: ThreadId, request: string, taskId: NodeId) =>
    sql`UPDATE jeongu_check_routes SET task_id = ${taskId}
      WHERE parent = ${parent} AND request = ${request} AND peer IS NOT NULL
        AND phase IN ('sending', 'retry') AND (task_id IS NULL OR task_id = ${taskId})
      RETURNING task_id`.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((rows) => (rows.length === 1 ? Effect.void : Effect.fail(unavailable()))),
    );
  return { choose, sending, refuse, attach };
});
