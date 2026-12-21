// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory fixtures for live file-drift hashing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { WorkflowReviewCardData } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { text, workflow } from "../workflows/workflow.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { agent, ask, check } from "../workflows/workflowAgent.ts";
import { computeReviewRevisionHash, WorkflowReviewHashError } from "./workflowReview.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

describe("workflowReview", () => {
  it.live(
    "enforces humanOnly, stamps provenance/digest, blocks approving drift, allows approves:false, and rehashes",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-review-"));
      const staged = NodePath.join(dir, "draft.txt");
      const pinned = NodePath.join(dir, "brief.txt");
      NodeFS.writeFileSync(staged, "v1");
      NodeFS.writeFileSync(pinned, "brief-1");

      const reviewCard = (producerSteps?: ReadonlyArray<string>): Schema.Json => ({
        version: 1,
        projectRoot: dir,
        summary: "Review draft",
        ...(producerSteps === undefined ? {} : { producerSteps: [...producerSteps] }),
        pinnedInputs: [{ path: "brief.txt" }, { path: "../escape.txt" }],
        items: [{ id: "i1", path: "draft.txt", label: "Draft", status: "changed" }],
        checks: [
          { label: "CLI", status: "fail", stepName: "cli-ok", provenance: "self_claim" },
          { label: "Critic", status: "pass", stepName: "critic", provenance: "self_claim" },
          { label: "Spoof", status: "pass", stepName: "draft", provenance: "blind_critic" },
        ],
      });

      const verdict = Schema.Struct({
        verdict: Schema.Literals(["pass", "warn", "fail"]),
        summary: Schema.String,
      });
      const wf = workflow(
        "review-wf",
        {
          version: 1,
          payload: Schema.Struct({
            mode: Schema.Literals(["no-human", "rehash", "revise", "narrow-producers"]),
          }),
          returns: Schema.Json,
        },
        ({ mode }) =>
          Effect.gen(function* () {
            if (mode === "no-human") {
              yield* ask("bad", {
                title: "No human gate",
                choices: ["Ship"],
                data: { review: reviewCard() },
              });
              return "unreachable";
            }
            yield* check("cli-ok", { command: process.execPath, args: ["-e", "0"], cwd: dir });
            yield* agent("draft", { brief: "Make", project: "p1" });
            if (mode === "narrow-producers") {
              yield* agent("draft-claude", { brief: "Polish", project: "p1" });
            }
            yield* agent("critic", {
              brief: "Check",
              project: "p1",
              rolePolicy: { readOnly: true },
              excludeFamily: "gemini",
              returns: verdict,
            });
            const ans = yield* ask("review", {
              title: "Ship?",
              choices: ["Ship", { value: "Revise", approves: false }],
              humanOnly: true,
              approvalScope: "creative",
              data: { review: reviewCard(mode === "narrow-producers" ? ["draft"] : undefined) },
            });
            return Option.getOrNull(ans);
          }),
      );

      const agents = Layer.succeed(
        WorkflowAgents,
        WorkflowAgents.of({
          start: (input) => Effect.succeed({ threadId: `t:${input.origin.step}`, turnId: "t1" }),
          result: (turn) =>
            Effect.succeed(
              turn.threadId === "t:critic"
                ? {
                    ending: "completed",
                    detail: "",
                    reply: "Warn",
                    output: { verdict: "warn", summary: "Tighten crop" },
                    executedModel: "claude-opus-5-5",
                    executedFamily: "claude",
                  }
                : turn.threadId === "t:draft-claude"
                  ? {
                      ending: "completed",
                      detail: "",
                      reply: "Polished",
                      executedModel: "claude-opus-5-5",
                      executedFamily: "claude",
                    }
                  : {
                      ending: "completed",
                      detail: "",
                      reply: "Made",
                      executedModel: "gemini-4-neon",
                      executedFamily: "gemini",
                    },
            ),
          interrupt: () => Effect.succeed("ended"),
          humanWaitIntervals: () => Effect.succeed([]),
        }),
      );

      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* WorkflowStepAuditStore;
        const env = yield* WorkflowEngine.layer([wf]).pipe(
          Layer.provide(agents),
          Layer.provide(ProcessRunner.layer),
          Layer.provide(Layer.succeed(WorkflowStepAuditStore, store)),
          Layer.build,
        );
        const workflows = Context.get(env, Workflows.Workflows);
        const human = { label: "App", sessionId: "s1" };

        const noHuman = yield* workflows.start(
          "review-wf",
          { mode: "no-human" },
          { idempotencyKey: "k0" },
        );
        const paused = yield* workflows.waitFor(noHuman.runId, (r) => r.status === "paused");
        assert.include(paused.detail ?? "", "humanOnly");

        const r1 = yield* workflows.start(
          "review-wf",
          { mode: "rehash" },
          { idempotencyKey: "k1" },
        );
        yield* workflows.waitFor(r1.runId, (r) => r.detail === "review");
        const q1 = (yield* workflows.questions).find((q) => q.runId === r1.runId)!;
        const req1 = q1.request as {
          revisionHash?: string;
          data?: { review?: WorkflowReviewCardData };
        };
        const initialHash = req1.revisionHash!;
        assert.isString(initialHash);
        assert.deepStrictEqual(
          req1.data?.review?.checks?.map((c) => [c.label, c.provenance, c.status]),
          [
            ["CLI", "cli", "pass"],
            ["Critic", "blind_critic", "warn"],
            ["Spoof", "self_claim", "pass"],
          ],
        );

        NodeFS.writeFileSync(staged, "v2");
        const driftErr = yield* Effect.flip(
          workflows.answer(r1.runId, "review", { choice: "Ship" }, human, {
            revisionHash: initialHash,
          }),
        );
        assert.include(driftErr.message, "REVISION_MISMATCH");

        const noSessErr = yield* Effect.flip(
          workflows.rehashQuestion(r1.runId, "review", { label: "App", sessionId: " " }),
        );
        assert.include(noSessErr.message, "HUMAN_ONLY_WAIT");
        const rehashed = yield* workflows.rehashQuestion(r1.runId, "review", human);
        assert.notStrictEqual(rehashed.revisionHash, initialHash);
        yield* workflows.answer(r1.runId, "review", { choice: "Ship" }, human, {
          revisionHash: rehashed.revisionHash,
        });
        const done1 = yield* workflows.waitFor(r1.runId, (r) => r.status === "completed");
        assert.strictEqual(
          (done1.result as { approvedRevisionHash?: string }).approvedRevisionHash,
          rehashed.revisionHash,
        );

        const r2 = yield* workflows.start(
          "review-wf",
          { mode: "revise" },
          { idempotencyKey: "k2" },
        );
        yield* workflows.waitFor(r2.runId, (r) => r.detail === "review");
        const q2 = (yield* workflows.questions).find((q) => q.runId === r2.runId)!;
        const hash2 = (q2.request as { revisionHash?: string }).revisionHash!;
        NodeFS.writeFileSync(pinned, "brief-2");
        yield* workflows.answer(r2.runId, "review", { choice: "Revise" }, human, {
          revisionHash: hash2,
        });
        const done2 = yield* workflows.waitFor(r2.runId, (r) => r.status === "completed");
        assert.isUndefined(
          (done2.result as { approvedRevisionHash?: string }).approvedRevisionHash,
        );

        const r3 = yield* workflows.start(
          "review-wf",
          { mode: "narrow-producers" },
          { idempotencyKey: "k3" },
        );
        yield* workflows.waitFor(r3.runId, (r) => r.detail === "review");
        const q3 = (yield* workflows.questions).find((q) => q.runId === r3.runId)!;
        const criticCheck = (
          q3.request as { data?: { review?: WorkflowReviewCardData } }
        ).data?.review?.checks?.find((c) => c.label === "Critic");
        assert.strictEqual(criticCheck?.provenance, "self_claim");

        // Genuine absence hashes deterministically; malformed parents & dangling links fail closed with preserved cause.
        const card = (path: string): WorkflowReviewCardData => ({
          version: 1,
          projectRoot: dir,
          summary: "Check",
          items: [{ id: "i1", path, label: "File", status: "changed" }],
        });
        assert.isString(yield* computeReviewRevisionHash(card("genuinely-missing.txt")));
        assert.isString(
          yield* computeReviewRevisionHash(card("missing-dir/genuinely-missing.txt")),
        );
        NodeFS.writeFileSync(NodePath.join(dir, "parent-file"), "not-a-dir");
        const malformedErr = yield* Effect.flip(
          computeReviewRevisionHash(card("parent-file/child.txt")),
        );
        assert.strictEqual(malformedErr._tag, "WorkflowReviewHashError");
        assert.strictEqual(malformedErr.reason, "Could not hash review files.");
        assert.strictEqual(
          (malformedErr.cause as NodeJS.ErrnoException | undefined)?.code,
          "ENOTDIR",
        );
        const hash3 = (q3.request as { revisionHash?: string }).revisionHash!;
        NodeFS.rmSync(staged);
        NodeFS.symlinkSync(NodePath.join(dir, "DO_NOT_LEAK_TARGET"), staged, "junction");
        const directErr = yield* Effect.flip(computeReviewRevisionHash(card("draft.txt")));
        assert.strictEqual(directErr._tag, "WorkflowReviewHashError");
        assert.strictEqual(directErr.reason, "Could not hash review files.");
        assert.notInclude(directErr.message, "DO_NOT_LEAK_TARGET");
        assert.strictEqual((directErr.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
        for (const eff of [
          Effect.asVoid(
            workflows.answer(r3.runId, "review", { choice: "Ship" }, human, {
              revisionHash: hash3,
            }),
          ),
          workflows.rehashQuestion(r3.runId, "review", human),
        ]) {
          const rpcErr = yield* Effect.flip(eff);
          assert.strictEqual(rpcErr.message, "Could not hash review files.");
          assert.instanceOf(rpcErr.cause, WorkflowReviewHashError);
          assert.strictEqual(
            ((rpcErr.cause as WorkflowReviewHashError).cause as NodeJS.ErrnoException | undefined)
              ?.code,
            "ENOENT",
          );
        }
        const r4 = yield* workflows.start(
          "review-wf",
          { mode: "rehash" },
          { idempotencyKey: "k4" },
        );
        const askPaused = yield* workflows.waitFor(r4.runId, (r) => r.status === "paused");
        assert.strictEqual(askPaused.detail, "Could not hash review files.");
        assert.strictEqual(
          text({ reason: "Import failed.", problem: "INTERNAL_DIAGNOSTIC_SENTINEL" }),
          "Import failed.",
        );
        assert.strictEqual(
          text({
            _tag: "RoomDomainError",
            problem: "Could not read room log.",
            cause: new Error("RAW_SQL_LEAK"),
          }),
          "Could not read room log.",
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
        Effect.scoped,
        Effect.provide(
          WorkflowStepAuditStore.layer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(NodeCrypto.layer),
          ),
        ),
      );
    },
  );
});
