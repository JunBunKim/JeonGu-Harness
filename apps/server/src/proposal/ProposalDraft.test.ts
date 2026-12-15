// oxlint-disable effecttsgo/node-builtin-import -- fixtures are written and the pinned Python is run outside Effect.
// Finish line 3g: every unsafe or unreadable draftPath is refused before anything is stored.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readProposalDraft } from "./ProposalDraft.ts";

const DRAFT = "# P\n\n## Summary\n- You want: x\n";

function workspace() {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-draft-"));
  const root = NodePath.join(base, "project");
  const outside = NodePath.join(base, "elsewhere");
  NodeFS.mkdirSync(NodePath.join(root, "reports"), { recursive: true });
  NodeFS.mkdirSync(outside, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "reports", "draft.md"), DRAFT);
  NodeFS.writeFileSync(NodePath.join(outside, "draft.md"), DRAFT);
  return { base, root, outside };
}

const code = (draftPath: string, roots: ReadonlyArray<string>) =>
  readProposalDraft(draftPath, roots).pipe(
    Effect.as("OK"),
    Effect.catchTags({ ProposalDraftError: (error) => Effect.succeed(error.code) }),
    Effect.provide(NodeServices.layer),
  );

describe("readProposalDraft", () => {
  it.effect("reads a draft inside the workspace", () =>
    Effect.gen(function* () {
      const { root } = workspace();
      const draft = yield* readProposalDraft(NodePath.join(root, "reports", "draft.md"), [
        root,
      ]).pipe(Effect.provide(NodeServices.layer));
      assert.strictEqual(draft.text, DRAFT);
    }),
  );

  it.effect(
    "3g: refuses relative, network, device, missing, directory, oversize, non-UTF-8 and outside paths",
    () =>
      Effect.gen(function* () {
        const { root, outside, base } = workspace();
        const big = NodePath.join(root, "reports", "big.md");
        NodeFS.writeFileSync(big, "x".repeat(256 * 1024 + 1));
        const exact = NodePath.join(root, "reports", "exact.md");
        NodeFS.writeFileSync(exact, "x".repeat(256 * 1024));
        const binary = NodePath.join(root, "reports", "binary.md");
        NodeFS.writeFileSync(binary, Buffer.from([0x23, 0x20, 0xc3, 0x28, 0xff]));
        const cases: Array<[string, string]> = [
          ["reports/draft.md", "RELATIVE_PATH"],
          [".\\reports\\draft.md", "RELATIVE_PATH"],
          ["\\\\server\\share\\draft.md", "NETWORK_OR_DEVICE_PATH"],
          ["//server/share/draft.md", "NETWORK_OR_DEVICE_PATH"],
          ["\\\\?\\C:\\draft.md", "NETWORK_OR_DEVICE_PATH"],
          ["\\\\.\\C:\\draft.md", "NETWORK_OR_DEVICE_PATH"],
          [NodePath.join(root, "reports", "missing.md"), "NOT_FOUND"],
          [NodePath.join(root, "reports"), "NOT_A_FILE"],
          [big, "TOO_LARGE"],
          [exact, "OK"],
          [binary, "INVALID_UTF8"],
          [NodePath.join(outside, "draft.md"), "OUTSIDE_WORKSPACE"],
          [NodePath.join(root, "..", "elsewhere", "draft.md"), "OUTSIDE_WORKSPACE"],
          [
            NodePath.join(NodeOS.tmpdir(), NodePath.basename(base), "elsewhere", "draft.md"),
            "OUTSIDE_WORKSPACE",
          ],
          [root, "NOT_A_FILE"],
        ];
        for (const [draftPath, expected] of cases) {
          assert.strictEqual(yield* code(draftPath, [root]), expected, draftPath);
        }
        assert.strictEqual(
          yield* code(NodePath.join(root, "reports", "draft.md"), []),
          "NO_WORKSPACE",
        );
      }),
  );

  it.effect("3g(vii): a junction inside the workspace that points outside is refused", () =>
    Effect.gen(function* () {
      const { root, outside } = workspace();
      const link = NodePath.join(root, "reports", "escape");
      NodeFS.symlinkSync(outside, link, "junction");
      assert.strictEqual(yield* code(NodePath.join(link, "draft.md"), [root]), "OUTSIDE_WORKSPACE");
    }),
  );

  it.effect(
    "3g(vii): real paths make a differently cased path to the same file match on Windows",
    () =>
      Effect.gen(function* () {
        const { root } = workspace();
        const draft = NodePath.join(root, "reports", "draft.md");
        const expected = (yield* HostProcess.Platform) === "win32" ? "OK" : "OUTSIDE_WORKSPACE";
        assert.strictEqual(yield* code(draft.toUpperCase(), [root.toLowerCase()]), expected);
      }),
  );
});
