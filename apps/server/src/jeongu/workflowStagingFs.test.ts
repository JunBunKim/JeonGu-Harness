// oxlint-disable effecttsgo/node-builtin-import -- disposable workspace assertions for crash-idempotent reject archival.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { workflow } from "../workflows/workflow.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { archiveRejectedStagingRun } from "./workflowStagingFs.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

const wf = workflow(
  "reject-crash",
  {
    version: 1,
    payload: Schema.Struct({ root: Schema.String, collide: Schema.Boolean }),
    returns: Schema.Json,
  },
  (p, run) =>
    Effect.gen(function* () {
      const staged = NodePath.join(p.root, ".jeongu/bot-staging", run.id, "a.md");
      const marker = NodePath.join(p.root, ".jeongu/bot-backup");
      const seeded = NodeFS.existsSync(NodePath.join(p.root, `.seeded-${run.id}`));
      if (!seeded) {
        NodeFS.mkdirSync(NodePath.dirname(staged), { recursive: true });
        NodeFS.writeFileSync(staged, "current-files");
        if (p.collide) {
          const prev = NodePath.join(marker, `${run.id}-rejected`, "staged");
          NodeFS.mkdirSync(prev, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(prev, "a.md"), "stale-previous");
        }
        NodeFS.writeFileSync(NodePath.join(p.root, `.seeded-${run.id}`), "1");
      }
      return yield* archiveRejectedStagingRun({ projectRoot: p.root }).pipe(
        Effect.catchTags({
          WorkflowTeamError: (e) => Effect.succeed({ errorCode: e.code, subject: e.subject }),
        }),
      );
    }),
);

const agents = Layer.succeed(
  WorkflowAgents,
  WorkflowAgents.of({
    start: (i) => Effect.succeed({ threadId: i.thread ?? i.key, turnId: "t1" }),
    result: () => Effect.succeed({ ending: "completed", detail: "", reply: "ok" }),
    interrupt: () => Effect.succeed("ended"),
    humanWaitIntervals: () => Effect.succeed([]),
  }),
);

it.live(
  "BU-6b1: archiveRejectedStagingRun recovers exact suffixed archive across EBUSY and crash-after-rename collision",
  () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-bu6b1-test-"));
    const [ws, dbPath] = [NodePath.join(tmp, "ws"), NodePath.join(tmp, "state.sqlite")];
    NodeFS.mkdirSync(ws, { recursive: true });
    const origRename = NodeFS.promises.rename;
    const withEngine = <A, E>(fn: (w: Workflows.Workflows["Service"]) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        yield* runMigrations();
        const env = yield* WorkflowEngine.layer([wf]).pipe(
          Layer.provide(Layer.mergeAll(agents, ProcessRunner.layer, WorkflowStepAuditStore.layer)),
          Layer.build,
        );
        return yield* fn(Context.get(env, Workflows.Workflows));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeSqliteClient.layer({ filename: dbPath }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
    let stage = 0;
    NodeFS.promises.rename = (async (src, dst) => {
      if (String(dst).endsWith("staged")) {
        if (stage === 0) {
          stage++;
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        if (stage === 1) {
          stage++;
          await origRename(src, dst);
          throw Object.assign(new Error("CRASH_AFTER_RENAME"), { code: "EIO" });
        }
      }
      return origRename(src, dst);
    }) as typeof origRename;
    return Effect.gen(function* () {
      const id = yield* withEngine((w) =>
        Effect.gen(function* () {
          const { runId } = yield* w.start(
            "reject-crash",
            { root: ws, collide: true },
            { idempotencyKey: "k-collide" },
          );
          yield* w.waitFor(runId, (r) => r.status === "paused");
          return runId;
        }),
      );
      yield* withEngine((w) =>
        Effect.gen(function* () {
          yield* w.resume(id);
          yield* w.waitFor(id, (r) => r.status === "paused");
        }),
      );
      NodeFS.promises.rename = origRename;
      const done = yield* withEngine((w) =>
        Effect.gen(function* () {
          yield* w.resume(id);
          return yield* w.waitFor(id, (r) => r.status === "completed");
        }),
      );
      const archivedTo = (done.result as { archivedTo: string }).archivedTo;
      assert.notStrictEqual(archivedTo, `.jeongu/bot-backup/${id}-rejected/staged`);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(ws, archivedTo, "a.md"), "utf8"),
        "current-files",
      );
      assert.strictEqual(
        NodeFS.readFileSync(
          NodePath.join(ws, `.jeongu/bot-backup/${id}-rejected/staged/a.md`),
          "utf8",
        ),
        "stale-previous",
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.promises.rename = origRename;
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
    );
  },
);
