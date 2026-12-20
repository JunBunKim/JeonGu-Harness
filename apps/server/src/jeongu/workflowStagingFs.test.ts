// oxlint-disable effecttsgo/node-builtin-import -- disposable workspace assertions for crash-idempotent reject archival.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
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
import { hashFileStreaming } from "./workflowReview.ts";
import { archiveRejectedStagingRun } from "./workflowStagingFs.ts";
import * as PromoteCore from "./workflowStagingPromoteCore.ts";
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

it.effect("validates promotion core targets, WAL, moves, ownership, and EXDEV safety", () =>
  Effect.promise(async () => {
    const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(j(NodeOS.tmpdir(), "promote-core-")));
    const [pfs, P, eq] = [NodeFS.promises, PromoteCore, assert.deepStrictEqual];
    const { link: origLink, open: origOpen, rename: origRename } = pfs;
    const rej = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
    const at = (p: string) => j(tmp, p);
    const rd = (p: string) => NodeFS.readFileSync(p, "utf8");
    const ex = (p: string) => NodeFS.existsSync(p);
    try {
      const [sA, bk] = [".jeongu/bot-staging/r1/a.txt", ".jeongu/bot-backup/r1-replaced"];
      const rev = (tp: string) =>
        ({ projectRoot: tmp, items: [{ path: sA, targetPath: tp }] }) as never;
      eq(P.resolvePromoteTargets("r1", rev("out/a.txt")), [{ s: sA, d: "out/a.txt" }]);
      assert.throws(() => P.resolvePromoteTargets("r1", rev(".jeongu/bot-backup/x")));
      const [wal, e1] = [at(".promote.json"), { s: sA, d: "out/a.txt", h: "h1", st: 1 as const }];
      const v: PromoteCore.PromoteWal = { meta: [1, "r1", "s", "h", bk], entries: [e1] };
      const dOk = { promoted: ["out/a.txt"], backedUp: [], revisionHash: "h" };
      const done: PromoteCore.PromoteWal = { ...v, entries: [{ ...e1, st: 2 }], done: dOk };
      writeFile(wal, JSON.stringify(done));
      eq(await P.readPromoteWal(wal, "r1", "s"), done);
      for (const bad of [
        { ...v, entries: [{}] },
        { ...v, entries: [{ ...e1, st: 3 }] },
        { ...v, entries: [{ s: ".jeongu/bot-staging/r2/a.txt", d: "out/a.txt" }] },
        { ...v, entries: [e1, { s: ".jeongu/bot-staging/r1/A.txt", d: "out/b.txt" }] },
        { ...v, entries: [{ s: sA, d: "out/a.txt" }], done: dOk },
        { ...done, done: { ...dOk, promoted: ["other.txt"] } },
        { ...done, done: { ...dOk, revisionHash: "wrong" } },
        { ...v, rolledBack: true, failed: ["REVISION_MISMATCH", "r1"] },
      ]) {
        writeFile(wal, JSON.stringify(bad));
        await rej(P.readPromoteWal(wal, "r1", "s"), "UNSAFE_PATH");
      }
      const [src, dst, b] = [at("src.txt"), at("dst.txt"), (f: string) => at(`${bk}/${f}`)];
      const mv = (f: string, s = src) => P.mvInRoot(tmp, `${bk}/${f}`, s);
      const h = (f: string) => at(P.backupHoldRel(`${bk}/${f}`));
      const w = writeFile;
      const onRen = (fn: () => void) => {
        pfs.rename = (async (a, b2) => (await origRename(a, b2), fn())) as typeof origRename;
      };
      w(src, "staged");
      w(b("keep.txt"), "existing");
      await rej(mv("keep.txt"), "EEXIST");
      onRen(() => w(b("race.txt"), "raced"));
      await rej(mv("race.txt"), "EEXIST");
      eq([rd(b("race.txt")), rd(src)], ["raced", "staged"]);
      onRen(() => {
        throw fsErr("EIO");
      });
      await rej(mv("eio.txt"), "EIO");
      eq(rd(src), "staged");
      onRen(() => (w(b("strand.txt"), "raced2"), w(src, "editor")));
      const eStr = await mv("strand.txt").catch((e) => e);
      pfs.rename = origRename;
      eq(
        [eStr?.code, rd(at(eStr.subject)), rd(b("strand.txt")), rd(src)],
        ["ROLLBACK_INCOMPLETE", "staged", "raced2", "editor"],
      );
      w(h("crash.txt"), "crashed-orig");
      eq(rd(await mv("crash.txt", at("absent.txt"))), "crashed-orig");
      w(b("coll.txt"), "other-backup");
      w(h("coll.txt"), "held-orig");
      await rej(mv("coll.txt", at("restored.txt")), "EEXIST");
      eq([rd(at("restored.txt")), rd(b("coll.txt"))], ["held-orig", "other-backup"]);
      w(h("done.txt"), "archived-v1");
      await pfs.link(h("done.txt"), b("done.txt"));
      eq(await mv("done.txt", at("no-alias.txt")), b("done.txt"));
      eq([rd(b("done.txt")), ex(at("no-alias.txt")) || ex(h("done.txt"))], ["archived-v1", false]);
      w(h("rb.txt"), "rb-orig");
      await pfs.link(h("rb.txt"), at("rb-src.txt"));
      eq(await mv("rb.txt", at("rb-src.txt")), b("rb.txt"));
      eq([rd(b("rb.txt")), ex(h("rb.txt")) || ex(at("rb-src.txt"))], ["rb-orig", false]);
      w(h("diff.txt"), "held");
      w(at("diff-src.txt"), "owner");
      await rej(mv("diff.txt", at("diff-src.txt")), "ROLLBACK_INCOMPLETE");
      eq([rd(h("diff.txt")), rd(at("diff-src.txt"))], ["held", "owner"]);
      w(src, "staged");
      NodeFS.mkdirSync(at("dir-src"));
      await rej(mv("dir.txt", at("dir-src")), "UNSAFE_PATH");
      eq([ex(at("dir-src")), rd(b("keep.txt"))], [true, "existing"]);
      w(at("overlap-p1.txt"), "owner-p1");
      w(at("overlap-one.txt"), "owner-one");
      const bOne = ".jeongu/bot-backup/r1-replaced/drafts/one.txt";
      const oldMv = `.jeongu/bot-backup/r1-replaced/drafts/.mv-${NodeCrypto.createHash("sha256").update(bOne.toLowerCase()).digest("hex").slice(0, 12)}/.p1`;
      eq(await P.mvInRoot(tmp, oldMv, at("overlap-p1.txt")), at(oldMv));
      eq(await P.mvInRoot(tmp, bOne, at("overlap-one.txt")), at(bOne));
      eq([rd(at(oldMv)), rd(at(bOne))], ["owner-p1", "owner-one"]);
      await rej(P.mvInRoot(tmp, ".jeongu/bot-backup/.jeongu-hold/abc/f", src), "UNSAFE_PATH");
      await rej(P.mvInRoot(tmp, "outside.txt", src), "UNSAFE_PATH");
      const unl = NodeFS.unlinkSync;
      const [stageAbs, lnk] = [at(".jeongu/bot-staging/r1"), at("linked.txt")];
      const snapA = j(stageAbs, `.snap-1/${sA}`);
      w(snapA, "v1");
      await pfs.link(snapA, lnk);
      const h1 = await hashFileStreaming(snapA);
      const [sSt, lSt] = [await P.lstatBig(snapA), await P.lstatBig(lnk)];
      const baseT: PromoteCore.PromoteTarget = {
        s: sA,
        d: "linked.txt",
        h: h1,
        st: 1,
        own: [P.inoKey(sSt), ".snap-1"],
      };
      const own = (t = baseT, st = lSt) => P.ownsPromotedDst(tmp, stageAbs, t, st);
      eq([await own(), await own({ s: sA, d: "linked.txt", h: h1, st: 2 })], [true, false]);
      pfs.open = (async (p, fl) => {
        const fh = await origOpen(p, fl);
        const mk = fh.createReadStream.bind(fh);
        fh.createReadStream = ((o) => {
          const rs = mk(o);
          rs.once("data", () => {
            NodeFS.writeFileSync(lnk, "v2");
            NodeFS.utimesSync(lnk, 1, 1);
          });
          return rs;
        }) as typeof fh.createReadStream;
        return fh;
      }) as typeof origOpen;
      eq(await own(), false);
      pfs.open = origOpen;
      NodeFS.writeFileSync(lnk, "v1");
      unl(lnk);
      w(lnk, "v1");
      eq(await own(), false);
      unl(lnk);
      await pfs.link(snapA, lnk);
      NodeFS.writeFileSync(lnk, "edited-in-place");
      eq(await own(baseT, await P.lstatBig(lnk)), false);
      pfs.link = (async (a, b2) =>
        String(a) === src ? Promise.reject(fsErr("EXDEV")) : origLink(a, b2)) as typeof origLink;
      await rej(
        P.linkExcl(src, dst, async () => w(dst, "owner-edit")),
        "EEXIST",
      );
      eq(rd(dst), "owner-edit");
      let fbIno: string | null = null;
      await P.linkExcl(src, at("fb.txt"), async (ino) => void (fbIno = ino));
      eq([rd(at("fb.txt")), fbIno], ["staged", P.inoKey(await P.lstatBig(at("fb.txt")))]);
      pfs.link = (async () => Promise.reject(fsErr("ENOTSUP"))) as typeof origLink;
      const noop = async () => {};
      await rej(P.linkExcl(src, at("nolink.txt"), noop), "ENOTSUP");
      eq(ex(at("nolink.txt")), false);
      await rej(mv("nolink-mv.txt", src), "ENOTSUP");
      eq(
        [rd(src), ex(b("nolink-mv.txt")), ex(NodePath.dirname(h("nolink-mv.txt")))],
        ["staged", false, false],
      );
      pfs.link = (async (a, b2) =>
        String(a) === src ? Promise.reject(fsErr("EXDEV")) : origLink(a, b2)) as typeof origLink;
      pfs.open = (async (p, fl) => {
        const fh = await origOpen(p, fl);
        fh.stat = (() => Promise.reject(fsErr("EBUSY"))) as typeof fh.stat;
        return fh;
      }) as typeof origOpen;
      let called = false;
      await rej(
        P.linkExcl(src, at("nostat.txt"), async () => void (called = true)),
        "EBUSY",
      );
      eq([called, ex(at("nostat.txt"))], [false, false]);
    } finally {
      Object.assign(pfs, { link: origLink, open: origOpen, rename: origRename });
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  }),
);
