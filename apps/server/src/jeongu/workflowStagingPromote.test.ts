// oxlint-disable effecttsgo/node-builtin-import -- disposable workspace assertions for WAL-journaled staged output promotion.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { RunContext, workflow } from "../workflows/workflow.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { computeDigestAsync } from "./workflowReview.ts";
import { promoteStagedReviewOutputs } from "./workflowStagingPromote.ts";
import { backupHoldRel, inoKey, type PromoteWal } from "./workflowStagingPromoteCore.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

const [j, pfs, eq] = [NodePath.join, NodeFS.promises, assert.deepStrictEqual];
const wf = (p: string, s: string) => (
  NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true }),
  NodeFS.writeFileSync(p, s, "utf8")
);
const put = (r: string, f: Record<string, string>) =>
  Object.entries(f).forEach(([k, v]) => wf(j(r, k), v));
const rd = (r: string, p: string) => NodeFS.readFileSync(j(r, p), "utf8");
const ex = (r: string, p: string) => NodeFS.existsSync(j(r, p));
const errOf = (code: string) => Object.assign(new Error("e"), { code });
const sha = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
const dig = (r: WorkflowReviewCardData) => Effect.promise(() => computeDigestAsync(r));
const tick = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(eff, Effect.forever(TestClock.adjust("1 second")));
const mkRev = (
  projectRoot: string,
  id: string,
  files: ReadonlyArray<string | [string, string]>,
  pinned?: string[],
): WorkflowReviewCardData => ({
  version: 1,
  projectRoot,
  summary: "Promote",
  ...(pinned ? { pinnedInputs: pinned.map((path) => ({ path })) } : {}),
  items: files.map((x, i) => {
    const [s, d] = typeof x === "string" ? [x, `drafts/${x}`] : x;
    return {
      id: `i${i}`,
      path: `.jeongu/bot-staging/${id}/${s}`,
      targetPath: d,
      label: s,
      status: "changed",
    };
  }),
});

it.effect("BU-6b2b: promoteStagedReviewOutputs verifies, backs up, rolls back, recovers", () => {
  const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(j(NodeOS.tmpdir(), "bu6b2b-promote-")));
  const [oLink, oRen, oStat, oRm] = [pfs.link, pfs.rename, pfs.stat, pfs.rm];
  let doneHit = false;
  const def = workflow(
    "promote-suite",
    { version: 1, payload: Schema.Struct({ mode: Schema.String }), returns: Schema.Json },
    ({ mode }) =>
      Effect.gen(function* () {
        const { runId } = yield* RunContext;
        const [seed, st] = [`.seeded-${runId}`, `.jeongu/bot-staging/${runId}`];
        const walRel = `${st}/.promote-${sha("promote-staged").slice(0, 12)}.json`;
        const first = !ex(tmp, seed);
        const promo = (
          review: WorkflowReviewCardData,
          approvedRevisionHash: string,
          targets?: Parameters<typeof promoteStagedReviewOutputs>[0]["targets"],
        ) =>
          promoteStagedReviewOutputs({
            projectRoot: tmp,
            review,
            approvedRevisionHash,
            ...(targets ? { targets } : {}),
          });
        if (mode === "ok") {
          const rev = mkRev(tmp, runId, [
            ["a.txt", "drafts/new.txt"],
            ["b.txt", "drafts/existing.txt"],
          ]);
          if (first)
            put(tmp, {
              "drafts/existing.txt": "owner-v0",
              [`${st}/a.txt`]: "new-a",
              [`${st}/b.txt`]: "new-b",
              [seed]: "1",
            });
          return (yield* promo(rev, yield* dig(rev))) as unknown as Schema.Json;
        }
        if (mode === "drift" || mode === "pinDrift") {
          put(tmp, { "pin.txt": "pin-v1", [`${st}/d.txt`]: "staged-v1" });
          const rev = mkRev(tmp, runId, [["d.txt", "drafts/drifted.txt"]], ["pin.txt"]);
          const ap = yield* dig(rev);
          wf(j(tmp, mode === "drift" ? `${st}/d.txt` : "pin.txt"), "mutated");
          return { code: (yield* Effect.flip(promo(rev, ap))).code };
        }
        if (mode === "rollback" || mode === "doneBusy" || mode === "linkEio") {
          const fs0 =
            mode === "rollback"
              ? ["same.txt", "r1.txt", "r2.txt"]
              : mode === "linkEio"
                ? ["e1.txt", "e2.txt"]
                : ["w1.txt", "w2.txt"];
          const rev = mkRev(tmp, runId, fs0);
          if (first) {
            put(
              tmp,
              mode === "rollback"
                ? {
                    "drafts/r1.txt": "orig-1",
                    "drafts/same.txt": "identical",
                    [`${st}/r1.txt`]: "v2-1",
                    [`${st}/same.txt`]: "identical",
                    [`${st}/r2.txt`]: "v2-2",
                  }
                : Object.fromEntries(fs0.map((f) => [`${st}/${f}`, f.slice(0, 2)])),
            );
            wf(j(tmp, seed), yield* dig(rev));
            let hit = false;
            if (mode === "rollback")
              pfs.link = (async (a, b) =>
                !hit && String(b).endsWith("r2.txt")
                  ? ((hit = true), Promise.reject(errOf("EBUSY")))
                  : oLink(a, b)) as typeof oLink;
            else if (mode === "linkEio")
              pfs.link = (async (a, b) => {
                await oLink(a, b);
                if (!hit && String(b).endsWith("e2.txt")) {
                  hit = true;
                  throw errOf("EIO");
                }
              }) as typeof oLink;
            else {
              const walAbs = NodePath.resolve(j(tmp, walRel));
              pfs.rename = (async (a, b) => {
                if (
                  !doneHit &&
                  NodePath.resolve(String(b)) === walAbs &&
                  JSON.parse(NodeFS.readFileSync(String(a), "utf8")).done !== undefined
                ) {
                  doneHit = true;
                  throw errOf("EBUSY");
                }
                return oRen(a, b);
              }) as typeof oRen;
            }
          }
          return { promoted: (yield* promo(rev, rd(tmp, seed))).promoted };
        }
        const mkWal = (ap: string, es: PromoteWal["entries"]): [string, PromoteWal] => {
          const bak = `.jeongu/bot-backup/${runId}-replaced`;
          return [bak, { meta: [1, runId, "promote-staged", ap, bak], entries: es }];
        };
        const snapOwn = (
          snap: string,
          f: string,
          body: string,
          link = true,
        ): [string | null, string] => {
          const [snapRel, dst] = [`${st}/${snap}/${st}/${f}`, `drafts/${f}`];
          put(tmp, { [snapRel]: body });
          if (link) {
            if (ex(tmp, dst)) NodeFS.unlinkSync(j(tmp, dst));
            NodeFS.linkSync(j(tmp, snapRel), j(tmp, dst));
          }
          return [inoKey(NodeFS.lstatSync(j(tmp, link ? dst : snapRel), { bigint: true })), snap];
        };
        if (mode === "recover" || mode === "recHashFail") {
          const [p1, p2] = mode === "recover" ? ["rec1.txt", "rec2.txt"] : ["hf1.txt", "hf2.txt"];
          const rev = mkRev(tmp, runId, [p1, p2]);
          if (first) {
            put(tmp, {
              [`drafts/${p1}`]: "rec-orig",
              [`drafts/${p2}`]: "rec-orig-2",
              [`${st}/${p1}`]: "rec-new-1",
              [`${st}/${p2}`]: "rec-new-2",
            });
            const ap = yield* dig(rev);
            const [bak, wal] = mkWal(ap, [
              { s: `${st}/${p1}`, d: `drafts/${p1}`, h: sha("rec-new-1"), st: 2 },
              { s: `${st}/${p2}`, d: `drafts/${p2}`, h: sha("rec-new-2") },
            ]);
            put(tmp, {
              [seed]: ap,
              [`${bak}/drafts/${p1}`]: "rec-orig",
              [`drafts/${p1}`]: "rec-new-1",
            });
            if (mode === "recHashFail") {
              wal.entries[0]!.own = snapOwn(".snap-rec", p1, "rec-new-1");
              put(tmp, { [`${bak}/drafts/${p2}`]: "rec-orig-2" });
              NodeFS.unlinkSync(j(tmp, `drafts/${p2}`));
              let hit = false;
              pfs.stat = (async (p, opts) =>
                !hit && String(p).includes(".snap-")
                  ? ((hit = true), Promise.reject(errOf("EIO")))
                  : oStat(p, opts)) as typeof oStat;
            }
            put(tmp, { [walRel]: JSON.stringify(wal) });
          }
          return { promoted: (yield* promo(rev, rd(tmp, seed))).promoted };
        }
        if (mode === "snapBusy") {
          const rev = mkRev(tmp, runId, ["sb.txt"]);
          if (first) {
            put(tmp, { [`${st}/sb.txt`]: "sb-new" });
            wf(j(tmp, seed), yield* dig(rev));
            pfs.rm = (async (p, opts) =>
              String(p).includes(".snap-")
                ? Promise.reject(errOf("EBUSY"))
                : oRm(p, opts)) as typeof oRm;
          }
          return { promoted: (yield* promo(rev, rd(tmp, seed))).promoted };
        }
        if (mode === "rbCrash" || mode === "subsetMismatch") {
          const [p1, p2] = mode === "rbCrash" ? ["b1.txt", "b2.txt"] : ["s1.txt", "s2.txt"];
          const rev = mkRev(tmp, runId, [p1, p2]);
          if (first) {
            put(tmp, {
              [`${st}/${p1}`]: `${p1}-new`,
              [`${st}/${p2}`]: `${p2}-new`,
              ...(mode === "rbCrash"
                ? { [`drafts/${p1}`]: `${p1}-orig`, [`drafts/${p2}`]: `${p2}-orig` }
                : {}),
            });
            const ap = yield* dig(rev);
            const [bak, wal] = mkWal(ap, [
              { s: `${st}/${p1}`, d: `drafts/${p1}`, h: sha(`${p1}-new`), st: 2 },
              { s: `${st}/${p2}`, d: `drafts/${p2}`, h: sha(`${p2}-new`), st: 1 },
            ]);
            if (mode === "rbCrash") {
              put(tmp, {
                [`${bak}/drafts/${p1}`]: `${p1}-orig`,
                [`${bak}/drafts/${p2}`]: `${p2}-orig`,
              });
              wal.entries[0]!.own = snapOwn(".snap-rb", p1, `${p1}-new`, false);
              wal.entries[1]!.own = snapOwn(".snap-rb", p2, `${p2}-new`, false);
            } else wal.entries[0]!.own = snapOwn(".snap-sub", p1, `${p1}-new`);
            put(tmp, { [seed]: ap, [walRel]: JSON.stringify(wal) });
          }
          if (mode === "subsetMismatch")
            return {
              code: (yield* Effect.flip(
                promo(rev, rd(tmp, seed), [
                  { stagedPath: `${st}/${p1}`, targetPath: `drafts/${p1}` },
                ]),
              )).code,
            };
          return { promoted: (yield* promo(rev, rd(tmp, seed))).promoted };
        }
        if (mode === "holdSubj") {
          const rev = mkRev(tmp, runId, ["h1.txt"]);
          if (first) {
            put(tmp, { "drafts/h1.txt": "owner-new", [`${st}/h1.txt`]: "h-v2" });
            const ap = yield* dig(rev);
            const [bak, wal] = mkWal(ap, [
              { s: `${st}/h1.txt`, d: "drafts/h1.txt", h: sha("h-v2"), st: 1 },
            ]);
            put(tmp, {
              [seed]: ap,
              [backupHoldRel(`${bak}/drafts/h1.txt`)]: "orig-hold",
              [walRel]: JSON.stringify(wal),
            });
          }
          const e = yield* Effect.flip(promo(rev, rd(tmp, seed)));
          return { code: e.code, subject: e.subject };
        }
        return {
          code: (yield* Effect.flip(
            promo(mkRev(tmp, runId, [["x.txt", ".jeongu/bot-backup/e.txt"]]), "a"),
          )).code,
        };
      }).pipe(Effect.orDie),
  );
  const db = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
    Layer.tap((ctx) => runMigrations().pipe(Effect.provide(ctx))),
  );
  const noop = WorkflowAgents.of({
    start: (i) => Effect.succeed({ threadId: i.thread ?? i.key, turnId: "t1" }),
    result: () => Effect.succeed({ ending: "completed", detail: "", reply: "ok" }),
    interrupt: () => Effect.succeed("ended"),
    humanWaitIntervals: () => Effect.succeed([]),
  });
  const layer = WorkflowEngine.layer([def]).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(WorkflowAgents, noop),
        ProcessRunner.layer,
        WorkflowStepAuditStore.layer.pipe(Layer.provide(db)),
        PlatformNodeCrypto.layer,
        db,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  return tick(
    Effect.gen(function* () {
      const w = yield* Workflows.Workflows;
      const go = (mode: string) =>
        Effect.gen(function* () {
          const { runId } = yield* w.start("promote-suite", { mode }, { idempotencyKey: mode });
          return { runId, run: yield* w.waitFor(runId, (r) => r.status !== "running") };
        });
      const r = (f: string) => rd(tmp, `drafts/${f}`);
      const e = (f: string) => ex(tmp, `drafts/${f}`);
      const two = (a: string, b: string) => [r(a), r(b)];
      const done = (id: string) =>
        w.resume(id).pipe(Effect.andThen(w.waitFor(id, (x) => x.status === "completed")));
      const ok = yield* go("ok");
      eq([ok.run.status, ...two("new.txt", "existing.txt")], ["completed", "new-a", "new-b"]);
      eq(rd(tmp, `.jeongu/bot-backup/${ok.runId}-replaced/drafts/existing.txt`), "owner-v0");
      eq(
        [(yield* go("drift")).run.result, e("drifted.txt")],
        [{ code: "REVISION_MISMATCH" }, false],
      );
      eq((yield* go("pinDrift")).run.result, { code: "REVISION_MISMATCH" });
      const rb = yield* go("rollback");
      pfs.link = oLink;
      eq(
        [rb.run.status, ...two("r1.txt", "same.txt"), e("r2.txt")],
        ["paused", "orig-1", "identical", false],
      );
      eq(
        [(yield* done(rb.runId)).status, ...two("r1.txt", "r2.txt")],
        ["completed", "v2-1", "v2-2"],
      );
      const dBusy = yield* go("doneBusy");
      pfs.rename = oRen;
      eq([doneHit, dBusy.run.status, e("w1.txt"), e("w2.txt")], [true, "paused", false, false]);
      eq(
        [(yield* done(dBusy.runId)).status, ...two("w1.txt", "w2.txt")],
        ["completed", "w1", "w2"],
      );
      const lEio = yield* go("linkEio");
      pfs.link = oLink;
      eq([lEio.run.status, e("e1.txt"), e("e2.txt")], ["paused", false, false]);
      eq([(yield* done(lEio.runId)).status, ...two("e1.txt", "e2.txt")], ["completed", "e1", "e2"]);
      const rh = yield* go("recHashFail");
      pfs.stat = oStat;
      eq([rh.run.status, ...two("hf1.txt", "hf2.txt")], ["paused", "rec-orig", "rec-orig-2"]);
      assert.include(rh.run.detail ?? "", "[backup:");
      eq(
        [(yield* done(rh.runId)).status, ...two("hf1.txt", "hf2.txt")],
        ["completed", "rec-new-1", "rec-new-2"],
      );
      const sb = yield* go("snapBusy");
      eq(sb.run.status, "paused");
      yield* w.resume(sb.runId);
      eq(
        (yield* w.waitFor(sb.runId, (x) => x.status === "paused" && x.pauses >= 2)).status,
        "paused",
      );
      pfs.rm = oRm;
      eq(
        [
          (yield* done(sb.runId)).status,
          r("sb.txt"),
          NodeFS.statSync(j(tmp, "drafts/sb.txt")).nlink,
        ],
        ["completed", "sb-new", 1],
      );
      const rbc = yield* go("rbCrash");
      const rbBak = `.jeongu/bot-backup/${rbc.runId}-replaced`;
      eq(
        [
          rbc.run.status,
          ...two("b1.txt", "b2.txt"),
          rd(tmp, `${rbBak}/drafts/b1.txt`),
          rd(tmp, `${rbBak}/drafts/b2.txt`),
        ],
        ["completed", "b1.txt-new", "b2.txt-new", "b1.txt-orig", "b2.txt-orig"],
      );
      eq(
        [(yield* go("subsetMismatch")).run.result, e("s1.txt"), e("s2.txt")],
        [{ code: "REVISION_MISMATCH" }, false, false],
      );
      assert.include(JSON.stringify((yield* go("holdSubj")).run.result), ".jeongu-hold");
      const rec = yield* go("recover");
      eq([rec.run.status, ...two("rec1.txt", "rec2.txt")], ["completed", "rec-new-1", "rec-new-2"]);
      eq((yield* go("unsafe")).run.result, { code: "UNSAFE_PATH" });
    }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        Object.assign(pfs, { link: oLink, rename: oRen, stat: oStat, rm: oRm });
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }),
    ),
    Effect.provide(layer),
  );
});
