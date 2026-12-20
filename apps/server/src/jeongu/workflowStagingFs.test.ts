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
const j = NodePath.join;
const fsErr = (code: string) => Object.assign(new Error(code), { code });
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
type Mode = "collide" | "foreign" | "occupied" | "fileParent" | "repair";
const wf = workflow(
  "reject-crash",
  {
    version: 1,
    payload: Schema.Struct({
      root: Schema.String,
      mode: Schema.Literals(["collide", "foreign", "occupied", "fileParent", "repair"]),
    }),
    returns: Schema.Json,
  },
  (p, run) =>
    Effect.sync(() => {
      const [backup, marker] = [j(p.root, ".jeongu/bot-backup"), j(p.root, `.seeded-${run.id}`)];
      if (NodeFS.existsSync(marker)) return;
      writeFile(j(p.root, ".jeongu/bot-staging", run.id, "a.md"), "current-files");
      const [ptr, rej] = [j(backup, `.reject-${run.id}-${HASH}.json`), `${run.id}-rejected`];
      if (p.mode === "repair") {
        writeFile(backup, "blocking-file");
      } else if (p.mode === "foreign") {
        NodeFS.mkdirSync(j(backup, "other-run-rejected"), { recursive: true });
        writePtr(ptr, "other-run", ".jeongu/bot-backup/other-run-rejected/staged");
      } else if (p.mode === "fileParent") {
        writeFile(j(backup, rej), "occupied-file");
        writePtr(ptr, run.id, `.jeongu/bot-backup/${rej}/staged`);
      } else {
        writeFile(j(backup, rej, "staged", "a.md"), "stale-previous");
        if (p.mode === "occupied") writePtr(ptr, run.id, `.jeongu/bot-backup/${rej}/staged`);
      }
      writeFile(marker, "1");
    }).pipe(Effect.andThen(archiveRejectedStagingRun({ projectRoot: p.root }).pipe(Effect.orDie))),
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
  "BU-6b1: archiveRejectedStagingRun recovers across EBUSY/crash and reallocates on foreign, occupied, or file-parent pointers",
  () => {
    const tmp = NodeFS.mkdtempSync(j(NodeOS.tmpdir(), "jeongu-bu6b1-test-"));
    NodeFS.mkdirSync(j(tmp, "ws"), { recursive: true });
    const ws = NodeFS.realpathSync(j(tmp, "ws"));
    const pfs = NodeFS.promises;
    const { rename: origRename, readFile: origRead, lstat: origLstat } = pfs;
    const read = (...seg: string[]) => NodeFS.readFileSync(j(ws, ...seg), "utf8");
    const dbLayer = Layer.mergeAll(
      NodeSqliteClient.layer({ filename: j(tmp, "state.sqlite") }),
      NodeServices.layer,
      PlatformNodeCrypto.layer,
    );
    const runEngine = <A, E>(fn: (w: Workflows.Workflows["Service"]) => Effect.Effect<A, E>) =>
      runMigrations().pipe(
        Effect.andThen(Layer.build(engineLayer)),
        Effect.flatMap((env) => fn(Context.get(env, Workflows.Workflows))),
        Effect.scoped,
        Effect.provide(dbLayer),
      );
    let [stage, failPtrRead, collideSrcAbs] = [0, true, null as string | null];
    pfs.lstat = (async (p, o) => {
      const par = NodePath.dirname(String(p));
      if (NodeFS.existsSync(par) && NodeFS.lstatSync(par).isFile()) throw fsErr("ENOTDIR");
      return origLstat(p, o as never);
    }) as typeof origLstat;
    pfs.rename = (async (src, dst) => {
      const srcAbs = NodePath.resolve(String(src));
      const hit = collideSrcAbs
        ? normCmp(srcAbs) === normCmp(collideSrcAbs)
        : normCmp(NodePath.dirname(srcAbs)) === normCmp(j(ws, ".jeongu/bot-staging"));
      if (hit) {
        collideSrcAbs ??= srcAbs;
        if (stage++ === 0) throw fsErr("EBUSY");
        if (stage === 2) {
          await origRename(src, dst);
          throw fsErr("EIO");
        }
      }
      return origRename(src, dst);
    }) as typeof origRename;
    const startWait = (w: Workflows.Workflows["Service"], mode: Mode, s: "paused" | "completed") =>
      w
        .start("reject-crash", { root: ws, mode }, { idempotencyKey: `k-${mode}` })
        .pipe(Effect.flatMap(({ runId }) => waitFor(w, runId, s)));
    return Effect.gen(function* () {
      const { runId: id } = yield* runEngine((w) => startWait(w, "collide", "paused"));
      yield* runEngine((w) => w.resume(id).pipe(Effect.andThen(waitFor(w, id, "paused"))));
      pfs.rename = origRename;
      pfs.readFile = (async (p, o) => {
        if (failPtrRead && String(p).includes(".reject-")) {
          failPtrRead = false;
          throw fsErr("EBUSY");
        }
        return origRead(p, o as never);
      }) as typeof origRead;
      yield* runEngine((w) => w.resume(id).pipe(Effect.andThen(waitFor(w, id, "paused"))));
      pfs.readFile = origRead;
      const runs = yield* runEngine((w) =>
        Effect.all([
          w.resume(id).pipe(Effect.andThen(waitFor(w, id, "completed"))),
          startWait(w, "foreign", "completed"),
          startWait(w, "occupied", "completed"),
          startWait(w, "fileParent", "completed"),
        ]),
      );
      runs.forEach((res, idx) => {
        const to = (res.result as { archivedTo: string }).archivedTo;
        const base = `.jeongu/bot-backup/${res.runId}-rejected`;
        assert.ok(to.startsWith(base) && read(to, "a.md") === "current-files");
        if (idx === 0 || idx === 2)
          assert.ok(to !== `${base}/staged` && read(base, "staged", "a.md") === "stale-previous");
        if (idx === 3) assert.strictEqual(read(base), "occupied-file");
      });
      assert.isFalse(NodeFS.existsSync(j(ws, ".jeongu/bot-backup/other-run-rejected/staged")));
      NodeFS.mkdirSync(j(tmp, "ws2"), { recursive: true });
      const ws2 = NodeFS.realpathSync(j(tmp, "ws2"));
      const { runId: repId } = yield* runEngine((w) =>
        w
          .start("reject-crash", { root: ws2, mode: "repair" }, { idempotencyKey: "k-repair" })
          .pipe(Effect.flatMap(({ runId }) => waitFor(w, runId, "paused"))),
      );
      NodeFS.rmSync(j(ws2, ".jeongu/bot-backup"));
      NodeFS.mkdirSync(j(ws2, ".jeongu/bot-backup"), { recursive: true });
      const rep = yield* runEngine((w) =>
        w.resume(repId).pipe(Effect.andThen(waitFor(w, repId, "completed"))),
      );
      const repTo = (rep.result as { archivedTo: string }).archivedTo;
      assert.strictEqual(NodeFS.readFileSync(j(ws2, repTo, "a.md"), "utf8"), "current-files");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          Object.assign(pfs, { rename: origRename, readFile: origRead, lstat: origLstat });
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }),
      ),
    );
  },
);
