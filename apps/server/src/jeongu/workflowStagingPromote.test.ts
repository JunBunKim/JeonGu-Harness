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
import * as Api from "../workflows/api.ts";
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
  const [oReal, oLstat, oOpen] = [pfs.realpath, pfs.lstat, pfs.open];
  let doneHit = false;
  let before: unknown;
  const tree = () =>
    NodeFS.readdirSync(tmp, { recursive: true, withFileTypes: true }).map((x) => {
      const p = j(x.parentPath, x.name);
      return [p, NodeFS.lstatSync(p).mtimeMs, x.isFile() ? NodeFS.readFileSync(p, "utf8") : null];
    });
  const def = workflow(
    "promote-suite",
    { version: 1, payload: Schema.Struct({ mode: Schema.String }), returns: Schema.Json },
    ({ mode }) =>
      Effect.gen(function* () {
        const { runId, store } = yield* RunContext;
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
        if (mode.startsWith("caught")) {
          const refused = Api.promoteStagedReviewOutputs({
            projectRoot: tmp,
            review: mkRev(tmp, runId, ["x.txt"]),
            approvedRevisionHash: "a",
          });
          yield* mode === "caughtExit"
            ? Effect.exit(refused)
            : Effect.catchCause(refused, () => Effect.succeed("ignored"));
          if (mode === "caughtThenAsk") yield* Api.ask("next", { title: "Next?", choices: ["ok"] });
          return "delivered";
        }
        if (mode === "ROLLBACK_INCOMPLETE" || mode === "REVISION_MISMATCH") {
          // The first pass leaves what a delivery that failed before the update had recorded.
          if (first) {
            const recorded = { ok: false, code: mode, subject: "drafts/x.txt" };
            yield* Api.step(
              "promote-staged",
              { returns: Schema.Json },
              Effect.sync(() => (put(tmp, { [seed]: "1" }), recorded)),
            );
            yield* Api.step("update", { returns: Schema.Null }, Effect.die("restarting"));
          }
          yield* Effect.exit(
            Api.promoteStagedReviewOutputs({
              projectRoot: tmp,
              review: mkRev(tmp, runId, ["x.txt"]),
              approvedRevisionHash: "a",
            }),
          );
          return "delivered";
        }
        if (mode === "heldLink" || mode === "heldAway" || mode === "secondCopy") {
          const [s, d] = [`${st}/${mode}.txt`, `drafts/${mode}.txt`];
          put(tmp, { [s]: "new", [d]: "owner original" });
          const [bak, wal] = mkWal("a", [
            { s, d, h: sha("new"), ...(mode === "heldAway" ? { exp: sha("owner original") } : {}) },
          ]);
          const hold = backupHoldRel(`${bak}/${d}`);
          if (mode !== "secondCopy") {
            // Held while moving to the backup, or while that move was being reversed.
            NodeFS.mkdirSync(j(tmp, NodePath.dirname(hold)), { recursive: true });
            NodeFS.linkSync(j(tmp, d), j(tmp, hold));
            if (mode === "heldAway") NodeFS.unlinkSync(j(tmp, d));
          } else
            for (const b of [bak, `${bak}-reconcile`]) put(tmp, { [`${b}/${d}`]: "kept copy" });
          put(tmp, { [walRel]: JSON.stringify(wal) });
          yield* store.stepStarted(runId, "promote-staged", "step");
          return (yield* Api.promoteStagedReviewOutputs({
            projectRoot: tmp,
            review: mkRev(tmp, runId, [`${mode}.txt`]),
            approvedRevisionHash: "a",
          })) as unknown as Schema.Json;
        }
        if (mode.startsWith("finished")) {
          const [a, b] = [`${mode}-a.txt`, `${mode}-b.txt`];
          const rev = mkRev(tmp, runId, [a, b]);
          put(tmp, { [`${st}/${a}`]: "a", [`${st}/${b}`]: "b" });
          const ap = yield* dig(rev);
          const [, wal] = mkWal(ap, [{ s: `${st}/${a}`, d: `drafts/${a}`, h: sha("a"), st: 2 }]);
          const done = { promoted: [`drafts/${a}`], backedUp: [], revisionHash: ap };
          put(tmp, { [walRel]: JSON.stringify({ ...wal, done }) });
          yield* store.stepStarted(runId, "promote-staged", "step");
          const asked = mode === "finishedOther" ? b : a;
          return (yield* Api.promoteStagedReviewOutputs({
            projectRoot: tmp,
            review: rev,
            approvedRevisionHash: ap,
            targets: [{ stagedPath: `${st}/${asked}`, targetPath: `drafts/${asked}` }],
            ...(mode === "finishedRunId" ? { runId: "another-run" } : {}),
          })) as unknown as Schema.Json;
        }
        if (mode === "rootBusy" || mode === "rootBroken") {
          put(tmp, { "a-file": "not a folder" });
          const projectRoot = j(tmp, "a-file", "project");
          yield* store.stepStarted(runId, "promote-staged", "step");
          if (mode === "rootBusy") pfs.realpath = (() => Promise.reject(errOf("EBUSY"))) as never;
          return (yield* Api.promoteStagedReviewOutputs({
            projectRoot,
            review: mkRev(projectRoot, runId, ["x.txt"]),
            approvedRevisionHash: "a",
          })) as unknown as Schema.Json;
        }
        if (mode.startsWith("cutOff")) {
          const fs3 = [1, 2, 3].map((n) => `${mode}-${n}.txt`);
          const rev = mkRev(tmp, runId, fs3);
          if (first) {
            put(tmp, Object.fromEntries(fs3.map((f) => [`${st}/${f}`, `new ${f}`])));
            const ap = yield* dig(rev);
            // One file replaced, one whose original is only in the backup, and one new file placed.
            const [bak, wal] = mkWal(
              ap,
              fs3.map((f, i) => ({
                s: `${st}/${f}`,
                d: `drafts/${f}`,
                h: sha(`new ${f}`),
                ...(mode === "cutOffNoHash" ? {} : { exp: i < 2 ? sha(`orig ${f}`) : null }),
                st: i === 1 ? 1 : 2,
              })),
            );
            if (mode === "cutOffBlocked") {
              const { s, h } = wal.entries[1]!;
              wal.entries[1] = { s, d: `drafts/${mode}-dir/2.txt`, h: h! };
              put(tmp, { [`drafts/${mode}-dir`]: "owner file" });
            }
            for (const i of [0, 2])
              wal.entries[i]!.own = snapOwn(".snap-cut", fs3[i]!, `new ${fs3[i]}`);
            for (const f of fs3.slice(0, 2)) put(tmp, { [`${bak}/drafts/${f}`]: `orig ${f}` });
            if (mode === "cutOffNoHash") put(tmp, { [`${bak}/drafts/${fs3[0]}`]: "" });
            if (mode === "cutOffNoHash" || mode === "cutOffLost")
              NodeFS.unlinkSync(j(tmp, `${bak}/drafts/${fs3[1]}`));
            if (mode === "cutOffLost") NodeFS.unlinkSync(j(tmp, `${bak}/drafts/${fs3[0]}`));
            if (mode === "cutOffEdited") put(tmp, { [`drafts/${fs3[0]}`]: "owner edit" });
            put(tmp, { [seed]: ap, [walRel]: JSON.stringify(wal) });
            if (mode !== "cutOffFreshRoots")
              yield* store.stepStarted(runId, "promote-staged", "step");
            const last = j(tmp, "drafts", fs3[2]!);
            if (mode === "cutOffLongPath")
              pfs.lstat = ((p: string, o: object) =>
                p === last ? Promise.reject(errOf("ENAMETOOLONG")) : oLstat(p, o)) as typeof oLstat;
            if (mode === "cutOffUnopened")
              pfs.open = ((p, ...o) =>
                p === last ? Promise.reject(errOf("EISDIR")) : oOpen(p, ...o)) as typeof oOpen;
            if (mode === "cutOff")
              pfs.rename = (async (a, b) =>
                String(a).endsWith(fs3[0]!)
                  ? Promise.reject(errOf("EBUSY"))
                  : oRen(a, b)) as typeof oRen;
          }
          const other = j(tmp, "other-project");
          put(other, { [`drafts/${fs3[0]}`]: "another project" });
          before = tree();
          return (yield* Api.promoteStagedReviewOutputs({
            projectRoot: tmp,
            review: mode.endsWith("Roots") ? { ...rev, projectRoot: other } : rev,
            approvedRevisionHash: rd(tmp, seed),
          })) as unknown as Schema.Json;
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

      // What workflows get now: a delivery cut off by a restart is undone, never finished.
      const cut = yield* go("cutOff");
      eq([cut.run.status, r("cutOff-2.txt")], ["paused", "orig cutOff-2.txt"]);
      pfs.rename = oRen;
      yield* w.resume(cut.runId);
      const undone = yield* w.waitFor(cut.runId, (x) => x.endedAt !== null);
      eq(
        [undone.status, ...two("cutOff-1.txt", "cutOff-2.txt"), e("cutOff-3.txt")],
        ["stopped", "orig cutOff-1.txt", "orig cutOff-2.txt", false],
      );
      assert.include(undone.detail ?? "", "your files are as they were");
      eq(rd(tmp, `.jeongu/bot-staging/${cut.runId}/cutOff-1.txt`), "new cutOff-1.txt");
      const edited = yield* go("cutOffEdited");
      const kept = `.jeongu/bot-backup/${edited.runId}-replaced`;
      eq(
        [edited.run.status, ...two("cutOffEdited-1.txt", "cutOffEdited-2.txt")],
        ["stopped", "owner edit", "orig cutOffEdited-2.txt"],
      );
      eq(rd(tmp, `${kept}/drafts/cutOffEdited-1.txt`), "orig cutOffEdited-1.txt");
      assert.include(edited.run.detail ?? "", `drafts/cutOffEdited-1.txt (copies are in ${kept}`);

      // No hash to check a truncated or missing backup against, then a hash and no backup.
      for (const mode of ["cutOffNoHash", "cutOffLost"]) {
        const { run, runId } = yield* go(mode);
        eq([run.status, r(`${mode}-1.txt`)], ["stopped", `new ${mode}-1.txt`]);
        eq([e(`${mode}-2.txt`), e(`${mode}-3.txt`)], [false, mode === "cutOffNoHash"]);
        assert.notInclude(run.detail ?? "", "as they were");
        for (const f of [`${mode}-1.txt`, `${mode}-2.txt`]) {
          const at = `.jeongu/bot-backup/${runId}-replaced/drafts/${f}`;
          assert.include(run.detail ?? "", `could not undo all of it. Check`);
          assert.include(run.detail ?? "", `drafts/${f} (any original is ${at})`);
        }
      }
      // The next file's folder became a file: only that one is left, and the proven one goes back.
      const { run: blocked, runId: blockedId } = yield* go("cutOffBlocked");
      eq(
        [blocked.status, ...two("cutOffBlocked-1.txt", "cutOffBlocked-dir")],
        ["stopped", "orig cutOffBlocked-1.txt", "owner file"],
      );
      assert.include(blocked.detail ?? "", "Check drafts/cutOffBlocked-dir/2.txt (any original is");
      const journal = `.promote-${sha("promote-staged").slice(0, 12)}.json`;
      const failure = (id: string) =>
        JSON.parse(rd(tmp, `.jeongu/bot-staging/${id}/${journal}`)).failed?.[0];
      eq(failure(blockedId), "ROLLBACK_INCOMPLETE");
      // Nor does a path the system itself refuses, met while looking at it or while opening it.
      for (const mode of ["cutOffLongPath", "cutOffUnopened"]) {
        const { run, runId } = yield* go(mode);
        Object.assign(pfs, { lstat: oLstat, open: oOpen });
        eq(
          [failure(runId), ...two(`${mode}-1.txt`, `${mode}-2.txt`)],
          ["ROLLBACK_INCOMPLETE", `orig ${mode}-1.txt`, `orig ${mode}-2.txt`],
        );
        assert.include(run.detail ?? "", `Check drafts/${mode}-3.txt (any original is`);
      }
      // An original that is only in the hold is named where it is, not where it was going.
      const away = yield* go("heldAway");
      const awayAt = backupHoldRel(`.jeongu/bot-backup/${away.runId}-replaced/drafts/heldAway.txt`);
      eq([rd(tmp, awayAt), e("heldAway.txt")], ["owner original", false]);
      assert.include(
        away.run.detail ?? "",
        `Check drafts/heldAway.txt (any original is ${awayAt})`,
      );
      // Looking at what was left moves nothing: with no hash, nothing could put it back.
      const link = yield* go("heldLink");
      const held = backupHoldRel(`.jeongu/bot-backup/${link.runId}-replaced/drafts/heldLink.txt`);
      eq([e("heldLink.txt") && r("heldLink.txt"), ex(tmp, held)], ["owner original", true]);
      const copy = yield* go("secondCopy");
      const second = `.jeongu/bot-backup/${copy.runId}-replaced-reconcile/drafts/secondCopy.txt`;
      eq([r("secondCopy.txt"), ex(tmp, second)], ["owner original", true]);
      for (const [x, at] of [[link, held] as const, [copy, second] as const]) {
        eq([x.run.status, failure(x.runId)], ["stopped", "ROLLBACK_INCOMPLETE"]);
        assert.include(x.run.detail ?? "", `(any original is ${at})`);
      }
      // A review of another project, before and during a delivery: neither folder changes.
      for (const mode of ["cutOffFreshRoots", "cutOffRoots"]) {
        const { run } = yield* go(mode);
        eq([run.status, tree()], ["stopped", before]);
      }
      // Whatever a script makes of the refusal, its run ends with it and does nothing more.
      const caught = yield* Effect.forEach(["caughtCause", "caughtExit", "caughtThenAsk"], go);
      eq(
        caught.map(({ run }) => [run.status, run.result, run.detail?.slice(0, 27)]),
        caught.map(() => ["stopped", null, "JeonGu no longer places Bot"]),
      );
      // So does one that replays a failure from before the update.
      const replayed = yield* Effect.forEach(["ROLLBACK_INCOMPLETE", "REVISION_MISMATCH"], (mode) =>
        Effect.gen(function* () {
          const { run, runId } = yield* go(mode);
          eq(run.status, "paused");
          yield* w.resume(runId);
          return yield* w.waitFor(runId, (x) => x.endedAt !== null);
        }),
      );
      eq(
        replayed.map((run) => [run.status, run.result, run.detail?.split(". ")[2]]),
        [
          [
            "stopped",
            null,
            "An earlier delivery was cut off part-way and JeonGu could not undo all of it",
          ],
          ["stopped", null, "An earlier delivery stopped because files had changed."],
        ],
      );
      // A finished delivery answers only for the run and the files it delivered.
      const finished = yield* Effect.forEach(["finished", "finishedOther", "finishedRunId"], go);
      eq(
        finished.map(({ run }) => run.status),
        ["completed", "stopped", "stopped"],
      );
      // Only what a later try can get past pauses the run.
      const broken = yield* go("rootBroken");
      const busy = yield* go("rootBusy");
      pfs.realpath = oReal;
      eq([broken.run.status, busy.run.status], ["stopped", "paused"]);
    }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        Object.assign(pfs, {
          link: oLink,
          rename: oRen,
          stat: oStat,
          rm: oRm,
          realpath: oReal,
          lstat: oLstat,
          open: oOpen,
        });
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }),
    ),
    Effect.provide(layer),
  );
});
