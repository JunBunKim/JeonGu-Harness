// oxlint-disable effecttsgo/node-builtin-import -- real folders, file identity and killed file calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Bot from "./botDraftDelivery.ts";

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
      ["UNSAFE_PATH", { stagingDir: ".jeongu/bot-staging/run-1" }],
      ["DUPLICATE_TARGET", { items: [item("a"), item("b", "docs/A.md")] }],
      ["MISSING_FILE", { items: [item("gone")] }],
      ["NO_TARGETS", { items: [] }],
    ];
    for (const [code, patch] of refused)
      assert.strictEqual((yield* Effect.flip(seal(p, patch))).code, code, JSON.stringify(patch));
  }),
);
