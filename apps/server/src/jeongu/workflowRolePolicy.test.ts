import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { evaluateClaudeSafetyFloor } from "./claudeSafetyFloor.ts";
import { runJeonGuMigrations } from "./JeonGuMigrations.ts";
import * as RP from "./workflowRolePolicy.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const storeLayer = RP.WorkflowRolePolicyStore.layer.pipe(Layer.provideMerge(db));

describe("workflowRolePolicy", () => {
  it.effect("binds immutably, inherits monotonically, and intersects without widening", () =>
    Effect.gen(function* () {
      yield* runJeonGuMigrations();
      const store = yield* RP.WorkflowRolePolicyStore;
      const [t1, child] = [ThreadId.make("t:1"), ThreadId.make("t:c")];
      const p1 = { writeRoots: ["drafts/"], disallowedTools: ["Bash"] };
      const b = yield* store.bindImmutable(t1, p1);
      assert.deepStrictEqual(b, { writeRoots: ["drafts"], disallowedTools: ["Bash"] });
      yield* store.bindImmutable(t1, b);
      const err = yield* Effect.flip(store.bindImmutable(t1, { readOnly: true }));
      assert.strictEqual(err._tag, "WorkflowRolePolicyError");
      yield* RP.inheritRolePolicyForChild(t1, child, store);
      assert.deepStrictEqual(yield* store.get(child), b);
      const p = { readOnly: true, allowDelegation: false, allowWorkflowControl: false };
      const c = { readOnly: false, allowDelegation: true, allowWorkflowControl: true };
      const m = RP.intersectRolePolicies(
        { ...p, writeRoots: ["drafts/ko"], disallowedTools: ["Bash"] },
        { ...c, writeRoots: ["drafts"], disallowedTools: ["WebFetch"] },
      );
      const exp = { ...p, writeRoots: ["drafts/ko"], disallowedTools: ["Bash", "WebFetch"] };
      assert.deepStrictEqual(m, exp);
      const empty = RP.intersectRolePolicies({ writeRoots: ["drafts"] }, { writeRoots: ["x"] });
      assert.deepStrictEqual(empty, { writeRoots: [] });
    }).pipe(Effect.provide(storeLayer)),
  );

  it("enforces readOnly, disallowedTools, and writeRoots in evaluateClaudeSafetyFloor", () => {
    const cwd = "C:\\Users\\u\\Documents\\UNIFIED AI DOCUMENTS\\Instagram Automation";
    const base = { userHome: "C:\\Users\\u", cwd };
    const f = (t: string, i: Record<string, unknown>, rp: RP.WorkflowRolePolicy) =>
      evaluateClaudeSafetyFloor({ ...base, toolName: t, toolInput: i, rolePolicy: rp });
    const rp = { writeRoots: ["drafts/"] };
    for (const [t, i, p, ok] of [
      ["Write", { file_path: "drafts/a.md" }, { readOnly: true }, false],
      ["Bash", { command: "git status" }, { readOnly: true }, false],
      ["Read", { file_path: "drafts/a.md" }, { readOnly: true }, true],
      ["WebFetch", {}, { disallowedTools: ["WebFetch"] }, false],
      ["Write", { file_path: "drafts/post.md" }, rp, true],
      ["Edit", { file_path: `${cwd}\\DRAFTS\\ko.md` }, rp, true],
      ["Write", { file_path: "../Instagram Poster/post.md" }, rp, false],
      ["Write", { file_path: "drafts-evil/post.md" }, rp, false],
      ["Write", { file_path: "drafts/post.md" }, { writeRoots: [] }, false],
    ] as const)
      assert.strictEqual(f(t, i, p) === null, ok);
  });
});
