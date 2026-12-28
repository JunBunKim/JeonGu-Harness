import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { evaluateClaudeSafetyFloor } from "./claudeSafetyFloor.mjs";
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
        { ...p, writeRoots: ["drafts/ko"], disallowedTools: ["Bash"], disableAutoMemory: true },
        { ...c, writeRoots: ["drafts"], disallowedTools: ["WebFetch"], disableAutoMemory: false },
      );
      const exp = {
        ...p,
        writeRoots: ["drafts/ko"],
        disallowedTools: ["Bash", "WebFetch"],
        disableAutoMemory: true,
      };
      assert.deepStrictEqual(m, exp);
      assert.deepStrictEqual(RP.intersectRolePolicies({}, { disableAutoMemory: true }), {
        disableAutoMemory: true,
      });
      const blindThread = ThreadId.make("t:blind");
      const boundBlind = yield* store.bindImmutable(blindThread, {
        readOnly: true,
        disableAutoMemory: true,
      });
      assert.deepStrictEqual(boundBlind, { readOnly: true, disableAutoMemory: true });
      assert.deepStrictEqual(yield* store.get(blindThread), {
        readOnly: true,
        disableAutoMemory: true,
      });
      assert.isFalse(
        RP.requiresClaudeRolePolicyEnforcement({ readOnly: true, disableAutoMemory: true }),
      );
      const empty = RP.intersectRolePolicies({ writeRoots: ["drafts"] }, { writeRoots: ["x"] });
      assert.deepStrictEqual(empty, { writeRoots: [] });
    }).pipe(Effect.provide(storeLayer)),
  );

  it.effect("reads policies beside the writer, except to confirm an immutable bind", () =>
    Effect.gen(function* () {
      const store = yield* RP.WorkflowRolePolicyStore;
      const threadId = ThreadId.make("t:routing");
      const { queries, trace } = traceSqlRouting();
      yield* trace(store.bindImmutable(threadId, { readOnly: true }));
      assert.deepStrictEqual(
        queries.splice(0).map(({ connection }) => connection),
        ["writer", "writer"],
      );
      assert.deepStrictEqual(yield* trace(store.get(threadId)), { readOnly: true });
      yield* trace(store.getConsultation(threadId));
      yield* trace(store.listConsultations(ProjectId.make("p:routing")));
      assert.deepStrictEqual(
        queries.map(({ connection }) => connection),
        ["reader", "reader", "reader"],
      );
    }).pipe(
      Effect.provide(
        RP.WorkflowRolePolicyStore.layer.pipe(Layer.provideMerge(layerReaderDatabase)),
      ),
    ),
  );

  it("enforces readOnly, disallowedTools, and writeRoots in evaluateClaudeSafetyFloor", () => {
    const cwd = "C:\\Users\\u\\Documents\\UNIFIED AI DOCUMENTS\\Instagram Automation";
    const base = { userHome: "C:\\Users\\u", cwd, documentsWorkFolder: "UNIFIED AI DOCUMENTS" };
    const f = (t: string, i: Record<string, unknown>, rp: RP.WorkflowRolePolicy) =>
      evaluateClaudeSafetyFloor({ ...base, toolName: t, toolInput: i, rolePolicy: rp });
    const rp = { writeRoots: ["drafts/"] };
    for (const [t, i, p, ok] of [
      ["Write", { file_path: "drafts/a.md" }, { readOnly: true }, false],
      ["Bash", { command: "git status" }, { readOnly: true }, false],
      ["PowerShell", { command: "Get-ChildItem" }, { readOnly: true }, false],
      ["Monitor", { command: "tail -f a.log" }, { readOnly: true }, false],
      ["Monitor", { command: "tail -f a.log" }, { disallowedTools: ["Bash"] }, false],
      ["Monitor", { command: "tail -f a.log" }, {}, true],
      ["PowerShell", { command: "Remove-Item drafts/a.md" }, {}, false],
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

  it("computes honest provider enforcement tiers and effective readOnly permissions", () => {
    const tier = RP.computeRolePolicyEnforcementTier;
    const claudeRo = tier({ driver: "claudeAgent", rolePolicy: { readOnly: true } });
    assert.strictEqual(claudeRo.tier, "host_enforced");
    assert.isFalse(claudeRo.allowDelegation);
    assert.isFalse(claudeRo.allowWorkflowControl);
    assert.strictEqual(
      tier({
        driver: "claudeAgent",
        rolePolicy: {
          writeRoots: [".jeongu/bot-staging"],
          disallowedTools: ["Bash", "PowerShell"],
        },
      }).tier,
      "host_enforced",
    );
    assert.strictEqual(
      tier({
        driver: "claudeAgent",
        rolePolicy: { writeRoots: [".jeongu/bot-staging"], disallowedTools: ["Bash"] },
      }).tier,
      "advisory",
    );
    assert.strictEqual(tier({ driver: "codex", rolePolicy: { readOnly: true } }).tier, "advisory");
    assert.strictEqual(
      tier({ driver: "codex", rolePolicy: { readOnly: true }, codexReadOnlyVerified: true }).tier,
      "host_enforced",
    );
    const agy = tier({ driver: "antigravity", rolePolicy: { readOnly: true } });
    assert.strictEqual(agy.tier, "detect_and_stop");
    assert.include(agy.detail, "a write can land before the cancel takes effect");
    assert.strictEqual(tier({ driver: "cursor", rolePolicy: { readOnly: true } }).tier, "advisory");
    assert.strictEqual(
      tier({ driver: "claudeAgent", rolePolicy: { readOnly: true }, isLinkedEnvironment: true })
        .tier,
      "unsupported",
    );
  });

  it.effect("returns safe errors with preserved cause on SQLite, JSON, and MCP failures", () =>
    Effect.gen(function* () {
      const store = yield* RP.WorkflowRolePolicyStore;
      const sql = yield* SqlClient.SqlClient;
      const [t1, tBad, c] = [ThreadId.make("t:1"), ThreadId.make("t:bad"), ThreadId.make("t:c")];
      const readMsg = "Could not read workflow role policy.";
      const saveMsg = "Could not save workflow role policy.";

      const readErr = yield* Effect.flip(store.get(t1));
      assert.strictEqual(readErr.reason, readMsg);
      assert.isDefined(readErr.cause);
      const saveErr = yield* Effect.flip(store.bindImmutable(t1, { readOnly: true }));
      assert.strictEqual(saveErr.reason, saveMsg);
      assert.isDefined(saveErr.cause);
      const mcpRead = yield* Effect.flip(RP.assertRolePolicyAllowsMcp(t1, "write", store));
      assert.deepStrictEqual([mcpRead.code, mcpRead.message], ["orchestration_error", readMsg]);

      yield* runJeonGuMigrations();
      yield* sql`INSERT INTO jeongu_workflow_role_policies (thread_id, policy_json, created_at) VALUES (${tBad}, ${'{"secret":"DO_NOT_LEAK_DB"'}, ${"2026-01-01T00:00:00.000Z"})`;
      const jsonErr = yield* Effect.flip(store.get(tBad));
      assert.strictEqual(jsonErr.reason, readMsg);
      assert.isDefined(jsonErr.cause);

      const failErr = new RP.WorkflowRolePolicyError({
        reason: "RAW_DB_SECRET",
        cause: new Error("SQLITE_SECRET"),
      });
      const failing: RP.WorkflowRolePolicyStore["Service"] = {
        ...store,
        get: () => Effect.succeed({ writeRoots: ["drafts"] }),
        bindImmutable: () => Effect.fail(failErr),
      };
      const mcpSave = yield* Effect.flip(RP.inheritRolePolicyForChild(t1, c, failing));
      assert.deepStrictEqual([mcpSave.code, mcpSave.message], ["orchestration_error", saveMsg]);
    }).pipe(Effect.provide(storeLayer)),
  );
});
