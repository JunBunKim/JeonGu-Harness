// oxlint-disable effecttsgo/node-builtin-import -- disposable workspace assertions for crash-idempotent reject archival.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { normalizeProjectPathForComparison as normCmp } from "@t3tools/shared/path";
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

const STEP = "archive-rejected-staging";
const HASH = NodeCrypto.createHash("sha256").update(STEP).digest("hex").slice(0, 12);
const writeFile = (p: string, s: string) => {
  NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true });
  NodeFS.writeFileSync(p, s);
};
const writePtr = (p: string, runId: string, destDir: string) =>
  writeFile(
    p,
    JSON.stringify({
      version: 1,
      runId,
      stepKey: STEP,
      stagingPath: `.jeongu/bot-staging/${runId}`,
      destDir,
    }),
  );
const wf = workflow(
  "reject-crash",
  {
    version: 1,
    payload: Schema.Struct({
      root: Schema.String,
      mode: Schema.Literals(["collide", "foreign", "occupied"]),
    }),
    returns: Schema.Json,
  },
  (p, run) =>
    Effect.gen(function* () {
      const backup = NodePath.join(p.root, ".jeongu/bot-backup");
      const marker = NodePath.join(p.root, `.seeded-${run.id}`);
      if (!NodeFS.existsSync(marker)) {
        writeFile(NodePath.join(p.root, ".jeongu/bot-staging", run.id, "a.md"), "current-files");
        const ptr = NodePath.join(backup, `.reject-${run.id}-${HASH}.json`);
        if (p.mode === "foreign") {
          NodeFS.mkdirSync(NodePath.join(backup, "other-run-rejected"), { recursive: true });
          writePtr(ptr, "other-run", ".jeongu/bot-backup/other-run-rejected/staged");
        } else {
          writeFile(
            NodePath.join(backup, `${run.id}-rejected`, "staged", "a.md"),
            "stale-previous",
          );
          if (p.mode === "occupied")
            writePtr(ptr, run.id, `.jeongu/bot-backup/${run.id}-rejected/staged`);
        }
        writeFile(marker, "1");
      }
      return yield* archiveRejectedStagingRun({ projectRoot: p.root }).pipe(Effect.orDie);
    }),
);

const engineLayer = WorkflowEngine.layer([wf]).pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        WorkflowAgents,
        WorkflowAgents.of({
          start: (i) => Effect.succeed({ threadId: i.thread ?? i.key, turnId: "t1" }),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "ok" }),
          interrupt: () => Effect.succeed("ended"),
          humanWaitIntervals: () => Effect.succeed([]),
        }),
      ),
      ProcessRunner.layer,
      WorkflowStepAuditStore.layer,
    ),
  ),
);
const waitFor = (w: Workflows.Workflows["Service"], id: string, s: "paused" | "completed") =>
  w.waitFor(id, (r) => r.status === s);

it.live(
  "BU-6b1: archiveRejectedStagingRun recovers across EBUSY/crash and reallocates on foreign or occupied pointers",
  () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-bu6b1-test-"));
    NodeFS.mkdirSync(NodePath.join(tmp, "ws"), { recursive: true });
    const ws = NodeFS.realpathSync(NodePath.join(tmp, "ws"));
    const [origRename, origRead] = [NodeFS.promises.rename, NodeFS.promises.readFile];
    const readA = (rel: string) => NodeFS.readFileSync(NodePath.join(ws, rel, "a.md"), "utf8");
    const runEngine = <A, E>(fn: (w: Workflows.Workflows["Service"]) => Effect.Effect<A, E>) =>
      runMigrations().pipe(
        Effect.andThen(Layer.build(engineLayer)),
        Effect.flatMap((env) => fn(Context.get(env, Workflows.Workflows))),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeSqliteClient.layer({ filename: NodePath.join(tmp, "state.sqlite") }),
            NodeServices.layer,
            PlatformNodeCrypto.layer,
          ),
        ),
      );
    let [stage, failPtrRead] = [0, true];
    let collideSrcAbs: string | null = null;
    NodeFS.promises.rename = (async (src, dst) => {
      const srcAbs = NodePath.resolve(String(src));
      const match = collideSrcAbs
        ? normCmp(srcAbs) === normCmp(collideSrcAbs)
        : normCmp(NodePath.dirname(srcAbs)) === normCmp(NodePath.join(ws, ".jeongu/bot-staging"));
      if (match) {
        collideSrcAbs ??= srcAbs;
        if (stage++ === 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        if (stage === 2) {
          await origRename(src, dst);
          throw Object.assign(new Error("CRASH_AFTER_RENAME"), { code: "EIO" });
        }
      }
      return origRename(src, dst);
    }) as typeof origRename;
    const startWait = (
      w: Workflows.Workflows["Service"],
      mode: "collide" | "foreign" | "occupied",
      s: "paused" | "completed",
    ) =>
      w
        .start("reject-crash", { root: ws, mode }, { idempotencyKey: `k-${mode}` })
        .pipe(Effect.flatMap(({ runId }) => waitFor(w, runId, s)));
    return Effect.gen(function* () {
      const { runId: id } = yield* runEngine((w) => startWait(w, "collide", "paused"));
      yield* runEngine((w) => w.resume(id).pipe(Effect.andThen(waitFor(w, id, "paused"))));
      NodeFS.promises.rename = origRename;
      NodeFS.promises.readFile = (async (p, o) => {
        if (failPtrRead && String(p).includes(".reject-")) {
          failPtrRead = false;
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        return origRead(p, o as never);
      }) as typeof origRead;
      yield* runEngine((w) => w.resume(id).pipe(Effect.andThen(waitFor(w, id, "paused"))));
      NodeFS.promises.readFile = origRead;
      const runs = yield* runEngine((w) =>
        Effect.all([
          w.resume(id).pipe(Effect.andThen(waitFor(w, id, "completed"))),
          startWait(w, "foreign", "completed"),
          startWait(w, "occupied", "completed"),
        ]),
      );
      runs.forEach((res, idx) => {
        const [to, base] = [
          (res.result as { archivedTo: string }).archivedTo,
          `.jeongu/bot-backup/${res.runId}-rejected/staged`,
        ];
        assert.ok(
          to.startsWith(`.jeongu/bot-backup/${res.runId}-rejected`) &&
            readA(to) === "current-files",
        );
        if (idx !== 1) assert.ok(to !== base && readA(base) === "stale-previous");
      });
      assert.isFalse(
        NodeFS.existsSync(NodePath.join(ws, ".jeongu/bot-backup/other-run-rejected/staged")),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          [NodeFS.promises.rename, NodeFS.promises.readFile] = [origRename, origRead];
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
    );
  },
);
