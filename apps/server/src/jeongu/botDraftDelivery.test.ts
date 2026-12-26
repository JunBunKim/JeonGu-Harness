// oxlint-disable effecttsgo/node-builtin-import -- real folders, file identity and killed file calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as Bot from "./botDraftDelivery.ts";
import { backupHoldRel } from "./workflowStagingPromoteCore.ts";

const sha = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
const stage = ".jeongu/bot-staging/run-1/r1";

const project = Effect.acquireRelease(
  Effect.sync(() => {
    const temp = NodeFS.realpathSync.native(NodeOS.tmpdir());
    const root = NodeFS.mkdtempSync(NodePath.join(temp, "bot-delivery-"));
    const at = (rel: string) => NodePath.join(root, rel);
    const put = (rel: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(at(rel)), { recursive: true });
      NodeFS.writeFileSync(at(rel), text);
    };
    const read = (rel: string) =>
      NodeFS.existsSync(at(rel)) ? NodeFS.readFileSync(at(rel), "utf8") : null;
    for (const name of ["a", "b", "new/c"]) put(`${stage}/${name}.md`, `${name} draft`);
    for (const name of ["a", "b"]) put(`docs/${name}.md`, `${name} original`);
    put("check.mjs", "check");
    return { root, at, put, read };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);
type Project = Effect.Success<typeof project>;

const item = (name: string, targetPath = `docs/${name}.md`) => ({ path: `${name}.md`, targetPath });
const seal = ({ root }: Project, patch: Partial<Bot.SealBotDraftInput> = {}) =>
  Bot.sealBotDraftCandidate({
    projectRoot: root,
    stagingDir: stage,
    items: [item("a"), item("b")],
    allowedWriteRoots: ["docs"],
    checkFiles: [{ path: "check.mjs" }, { path: "docs/check.md" }],
    nestedProjectRoots: ["docs/other"],
    ...patch,
  });

it.effect("sealing binds drafts, destinations and baselines, and refuses unsafe items", () =>
  Effect.gen(function* () {
    const p = yield* project;
    const items = [item("new/c"), item("a")];
    const sealed = yield* seal(p, { items });
    assert.deepStrictEqual(
      sealed.targets.map((t) => [t.stagedPath, t.targetPath, t.stagedSha256, t.priorTargetSha256]),
      [
        [`${stage}/a.md`, "docs/a.md", sha("a draft"), sha("a original")],
        [`${stage}/new/c.md`, "docs/new/c.md", sha("new/c draft"), null],
      ],
    );
    assert.deepStrictEqual(yield* seal(p, { items: items.toReversed() }), sealed);
    p.put("docs/a.md", "owner edit");
    assert.notStrictEqual((yield* seal(p, { items })).candidateHash, sealed.candidateHash);

    NodeFS.mkdirSync(p.at("elsewhere"));
    NodeFS.symlinkSync(p.at("elsewhere"), p.at("docs/link"), "junction");
    NodeFS.symlinkSync(p.at("elsewhere"), p.at(`${stage}/link`), "junction");
    p.put("elsewhere/a.md", "outside");
    const refused: Array<[string, Partial<Bot.SealBotDraftInput>]> = [
      ...["src/a.md", "docs/../a.md", "docs/.git/a", "docs/.jeongu/a", "docs/CHECK.md"]
        .concat("docs/other/a.md", "docs/link/a.md", "docs/a.md:stream", "docs/.git./a", "docs")
        .map((target): [string, Partial<Bot.SealBotDraftInput>] => [
          "UNSAFE_PATH",
          { items: [item("a", target)] },
        ]),
      ["UNSAFE_PATH", { items: [item("a", "team/a.md")], allowedWriteRoots: ["team"] }],
      ["UNSAFE_PATH", { items: [{ path: "../../../../docs/b.md", targetPath: "docs/a.md" }] }],
      ["UNSAFE_PATH", { items: [item("link/a", "docs/a.md")] }],
      ["UNSAFE_PATH", { items: [item("a", "ABSENT")], allowedWriteRoots: ["absent"] }],
      ["UNSAFE_PATH", { stagingDir: ".jeongu/bot-staging/run-1" }],
      ["DUPLICATE_TARGET", { items: [item("a"), item("b", "docs/A.md")] }],
      ["MISSING_FILE", { items: [item("gone")] }],
      ["NO_TARGETS", { items: [] }],
    ];
    for (const [code, patch] of refused)
      assert.strictEqual((yield* Effect.flip(seal(p, patch))).code, code, JSON.stringify(patch));
  }),
);

const backups = ".jeongu/bot-backup/run-1-";
const mission = (canonicalProjectRoot: string) => {
  return { environmentId: "e", projectId: "p", canonicalProjectRoot };
};
/** `dieAt` stops the server at that check: 1 is the first, then one follows every logged step. */
const deliver = (
  p: Project,
  patch: Partial<Bot.ApplyBotDraftInput> & Pick<Bot.ApplyBotDraftInput, "candidate">,
  dieAt = 0,
) => {
  let checks = 0;
  return Bot.applyVerifiedBotDraft({
    projectRoot: p.root,
    runId: "run-1",
    round: 1,
    missionBinding: mission(p.root),
    expectedCheckFiles: [{ path: "check.mjs", sha256: sha("check") }],
    verifyAuthorizer: () => (++checks === dieAt ? Effect.die("stopped") : Effect.succeed(true)),
    verifyAudit: (hash) => Effect.succeed(hash === patch.candidate.candidateHash),
    ...patch,
  });
};

const allWrites = "rename link unlink writeFile copyFile mkdir rm rmdir open";
/**
 * From the `failAt`th change to the disk on, nothing more is written, as if the server were gone.
 * A path stops it where a move into the backup area has taken the file but not yet put it there.
 */
const withServerGone = <A, E>(
  failAt: number | string,
  run: Effect.Effect<A, E>,
  writes = allWrites,
) =>
  Effect.suspend(() => {
    const names = writes.split(" ");
    const disk = NodeFS.promises as unknown as Record<string, (...a: unknown[]) => unknown>;
    const real = Object.fromEntries(names.map((name) => [name, disk[name]!]));
    let [changes, gone] = [0, false];
    for (const name of names)
      disk[name] = (...args) => {
        if (name === "open" && args[1] !== "wx") return real[name]!(...args);
        const path = String(args[1]).replaceAll("\\", "/");
        gone ||= ++changes === failAt || (name === "link" && path.endsWith(`/${failAt}`));
        return gone
          ? Promise.reject(Object.assign(new Error("gone"), { code: "EIO" }))
          : real[name]!(...args);
      };
    return Effect.exit(run).pipe(
      Effect.map((exit) => ({ exit, survived: !gone })),
      Effect.ensuring(Effect.sync(() => Object.assign(disk, real))),
    );
  });

const backupOfA = `${backups}replaced/r1/docs/a.md`;

// "new/c" is delivered last, so the owner's own new/c.md turns the second row into a rollback.
it.effect.each([
  { status: "applied", owner: null, live: ["a draft", "new/c draft", "a original", null] },
  { status: "rolled_back", owner: "mine", live: ["a original", "mine", "a original", "a draft"] },
])("ends as $status once, wherever the server stopped", ({ status, owner, live }) =>
  Effect.gen(function* () {
    for (let failAt = 1, survived = false; !survived; failAt++) {
      const p = yield* project;
      const candidate = yield* seal(p, { items: [item("a"), item("new/c")] });
      if (owner !== null) {
        yield* Effect.exit(deliver(p, { candidate }, 3));
        p.put("docs/new/c.md", owner);
      }
      ({ survived } = yield* withServerGone(failAt, deliver(p, { candidate })));
      const result = yield* deliver(p, { candidate });
      assert.strictEqual(result.status, status, `stopped at ${failAt}`);
      const files = [backupOfA, `${backups}rolled-back/r1/docs/a.md`];
      const now = ["docs/a.md", "docs/new/c.md", ...files].map(p.read);
      assert.deepStrictEqual(now, live, `stopped at ${failAt}`);
      assert.deepStrictEqual(NodeFS.readdirSync(p.at("docs")), ["a.md", "b.md", "new"]);
      assert.strictEqual(NodeFS.statSync(p.at("docs/a.md")).nlink, 1);
      p.put("docs/a.md", "later owner edit");
      assert.deepStrictEqual(yield* deliver(p, { candidate }), result);
      assert.strictEqual(p.read("docs/a.md"), "later owner edit");
    }
  }),
);

it.effect("finishes a half-done backup, unless the owner has made a new file there", () =>
  Effect.gen(function* () {
    const held = backupHoldRel(backupOfA);
    for (const next of ["retry", "already put back", "owner's new file"]) {
      const p = yield* project;
      const candidate = yield* seal(p);
      // First the server stops. Then the log can be written, but the held file can't be linked.
      for (const writes of [allWrites, "link"]) {
        const { exit } = yield* withServerGone(backupOfA, deliver(p, { candidate }), writes);
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(exit));
        assert.isNull(p.read("docs/a.md"));
      }
      if (next === "already put back") NodeFS.linkSync(p.at(held), p.at("docs/a.md"));
      if (next === "owner's new file") p.put("docs/a.md", "owner");
      const result: unknown = yield* deliver(p, { candidate });
      if (next !== "owner's new file") {
        assert.propertyVal(result, "status", "applied", next);
        continue;
      }
      const [status, reason] = ["rollback_incomplete", "targets_changed"];
      const issue = "changed_after_delivery_began";
      const files = [{ targetPath: "docs/a.md", issue, backupPath: held }];
      assert.deepStrictEqual(result, { status, reason, files });
      assert.deepStrictEqual([p.read("docs/a.md"), p.read(held)], ["owner", "a original"]);
      NodeFS.renameSync(p.at("docs/a.md"), p.at("mine.md"));
      assert.deepStrictEqual(yield* deliver(p, { candidate }), result);
      assert.deepStrictEqual([p.read("docs/a.md"), p.read("docs/b.md")], [null, "b original"]);
    }
  }),
);

it.effect("a half-done rollback names the original, the held draft and a damaged backup", () =>
  Effect.gen(function* () {
    const p = yield* project;
    const candidate = yield* seal(p);
    yield* Effect.exit(deliver(p, { candidate }, 3));
    p.put("check.mjs", "changed");
    const draft = `${backups}rolled-back/r1/docs/a.md`;
    yield* withServerGone(draft, deliver(p, { candidate }));
    p.put("docs/a.md", "owner");
    p.put(backupOfA, "bad");
    const heldPath = backupHoldRel(draft);
    const at = { targetPath: "docs/a.md", backupPath: backupOfA, heldPath };
    const result: unknown = yield* deliver(p, { candidate });
    assert.deepStrictEqual(result, {
      status: "rollback_incomplete",
      reason: "check_files_changed",
      files: [
        { ...at, issue: "changed_after_delivery_began" },
        { ...at, issue: "backup_missing_or_damaged" },
      ],
    });
    assert.strictEqual(p.read("docs/a.md"), "owner");
  }),
);

const ownerWrites = (p: Project) => p.put("docs/a.md", "owner");
const ownerRecreates = (p: Project) => {
  p.put("docs/copy.md", "a draft");
  NodeFS.renameSync(p.at("docs/copy.md"), p.at("docs/a.md"));
};
const [conflict, damaged] = ["changed_after_delivery_began", "backup_missing_or_damaged"];
// Check 2 follows A's backup, 3 its placement, 4 B's backup.
it.effect.each<[string, number, (p: Project) => void, string, string | null]>([
  ["creates backed-up A", 2, ownerWrites, conflict, "owner"],
  ["edits placed A", 3, ownerWrites, conflict, "owner"],
  ["edits placed A once B is backed up", 4, ownerWrites, conflict, "owner"],
  ["recreates placed A with the same bytes", 3, ownerRecreates, conflict, "a draft"],
  ["removes placed A", 3, (p) => NodeFS.rmSync(p.at("docs/a.md")), conflict, null],
  ["loses the backup of placed A", 3, (p) => NodeFS.rmSync(p.at(backupOfA)), damaged, "a draft"],
  ["damages the backup of placed A", 3, (p) => p.put(backupOfA, "bad"), damaged, "a draft"],
])("stops as rollback_incomplete when the owner %s", ([, dieAt, act, issue, a]) =>
  Effect.gen(function* () {
    const p = yield* project;
    const candidate = yield* seal(p);
    yield* Effect.exit(deliver(p, { candidate }, dieAt));
    act(p);
    const state = () => [
      ...["docs/a.md", "docs/b.md"].map(p.read),
      NodeFS.statSync(p.at("docs/a.md"), { throwIfNoEntry: false })?.ino,
    ];
    const expected = [a, "b original", state()[2]];
    for (const _ of ["first restart", "retry"]) {
      const result: unknown = yield* deliver(p, { candidate });
      const [status, reason] = ["rollback_incomplete", "targets_changed"];
      const files = [{ targetPath: "docs/a.md", issue, backupPath: backupOfA }];
      assert.deepStrictEqual(result, { status, reason, files });
      assert.deepStrictEqual(state(), expected);
    }
  }),
);

it.effect.each<[string, (p: Project) => Partial<Bot.ApplyBotDraftInput> | void]>([
  ["not_authorized", () => ({ verifyAuthorizer: () => Effect.succeed(false) })],
  ["not_authorized", (p) => ({ missionBinding: mission(p.at("docs")) })],
  ["check_files_changed", (p) => p.put("check.mjs", "exit 0")],
  ["audit_missing", () => ({ verifyAudit: () => Effect.succeed(false) })],
  ["draft_changed", (p) => p.put(`${stage}/b.md`, "swapped")],
  ["targets_changed", (p) => p.put("docs/b.md", "b edited")],
])("%s refuses a new delivery and undoes a started one", ([reason, breakIt]) =>
  Effect.gen(function* () {
    for (const started of [false, true]) {
      const p = yield* project;
      const candidate = yield* seal(p);
      if (started) yield* Effect.exit(deliver(p, { candidate }, 3));
      assert.strictEqual(p.read("docs/a.md"), started ? "a draft" : "a original");
      const result: unknown = yield* deliver(p, { candidate, ...breakIt(p) });
      const status = started ? "rolled_back" : "refused";
      const edited = reason === "targets_changed";
      const issue = { issue: "changed_before_delivery", targetPath: "docs/b.md", backupPath: null };
      assert.deepStrictEqual(result, { status, reason, files: edited ? [issue] : [] });
      assert.strictEqual(p.read("docs/a.md"), "a original");
      assert.strictEqual(p.read("docs/b.md"), edited ? "b edited" : "b original");
    }
  }),
);
