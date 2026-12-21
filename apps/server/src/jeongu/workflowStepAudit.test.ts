import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { workflow } from "../workflows/workflow.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { agent, ask, check } from "../workflows/workflowAgent.ts";
import { resolveReviewCheckProvenance, WorkflowStepAuditStore } from "./workflowStepAudit.ts";

describe("workflowStepAudit", () => {
  it.live(
    "persists check() CLI exit codes, agent() audit rows, and ask() approves metadata",
    () => {
      const tiers = [
        ["linked-missing", undefined, "unsupported", "remote"],
        ["critic", "claudeAgent", "host_enforced", "local"],
        ["detect", " antigravity ", "detect_and_stop", "local"],
        ["advisory", "codex", "advisory", "local"],
        ["linked", "codex", "unsupported", "remote"],
        ["missing", undefined, "unknown", "local"],
      ] as const;
      const verdict = Schema.Struct({
        verdict: Schema.Literals(["pass", "warn", "fail"]),
        summary: Schema.String,
      });
      const wf = workflow(
        "audit-wf",
        { version: 1, payload: Schema.Struct({}), returns: Schema.Number },
        () =>
          Effect.gen(function* () {
            const ok = yield* check("cli-ok", {
              command: process.execPath,
              args: ["-e", "0"],
              cwd: process.cwd(),
            });
            const fail = yield* check("cli-fail", {
              command: process.execPath,
              args: ["-e", "process.exit(2)"],
              cwd: process.cwd(),
            });
            yield* agent("draft", { brief: "Make draft", project: "p1" });
            const critic = {
              brief: "Review draft",
              project: "p1",
              rolePolicy: { readOnly: true },
              excludeFamily: "gemini",
              returns: verdict,
            };
            for (const [name, , , environment] of tiers)
              yield* agent(name, { ...critic, environment });
            yield* ask("review", {
              title: "Ship?",
              choices: ["Approve", { value: "Revise", approves: false }],
            });
            return ok.exitCode + fail.exitCode;
          }),
      );
      const agents = Layer.succeed(
        WorkflowAgents,
        WorkflowAgents.of({
          start: ({ origin, environment }) =>
            Effect.succeed({
              threadId: `t:${origin.step}`,
              turnId: "turn-1",
              environment: environment === "local" ? undefined : environment,
            }),
          result: (turn) =>
            Effect.succeed(
              turn.threadId !== "t:draft"
                ? {
                    ending: "completed",
                    detail: "",
                    reply: "Done",
                    output: { verdict: "pass", summary: "Solid" },
                    executedDriver: tiers.find(([name]) => turn.threadId === `t:${name}`)?.[1],
                    executedModel: "claude-opus-5-5",
                    executedFamily: "claude",
                  }
                : {
                    ending: "completed",
                    detail: "",
                    reply: "Ready",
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
        const engine = yield* WorkflowEngine.layer([wf]).pipe(
          Layer.provide(agents),
          Layer.provide(ProcessRunner.layer),
          Layer.provide(Layer.succeed(WorkflowStepAuditStore, store)),
          Layer.build,
        );
        const workflows = Context.get(engine, Workflows.Workflows);
        const { runId } = yield* workflows.start("audit-wf", {}, { idempotencyKey: "k1" });
        yield* workflows.waitFor(runId, (r) => r.detail === "review");
        const recorded = yield* store.listForRun(runId);
        assert.deepStrictEqual(
          recorded.map((r) => [r.stepName, r.role, r.executedFamily, r.readOnly, r.exitCode]),
          [
            ["cli-ok", "cli", null, false, 0],
            ["cli-fail", "cli", null, false, 2],
            ["draft", "maker", "gemini", false, null],
            ...tiers.map(([name]) => [name, "critic", "claude", true, null]),
          ],
        );
        assert.strictEqual(
          recorded.find((r) => r.stepName === "critic")?.structuredVerdictJson,
          JSON.stringify({ verdict: "pass", summary: "Solid" }),
        );
        for (const [stepName, driver, tier] of tiers) {
          const row = recorded.find((r) => r.stepName === stepName)!;
          assert.strictEqual(row.executedDriver, driver?.trim() ?? null);
          assert.strictEqual(row.enforcementTier, tier === "unknown" ? null : tier);
          const claim = { stepName, label: stepName, status: "warn", provenance: "cli" } as const;
          const evidence = resolveReviewCheckProvenance(claim, recorded, [], "displayed");
          assert.deepInclude(evidence, { enforcementTier: tier, coverage: "unknown" });
        }
        const [q] = yield* workflows.questions;
        assert.deepStrictEqual((q?.request as { choiceDetails?: unknown })?.choiceDetails, [
          { value: "Revise", approves: false },
        ]);
        yield* workflows.answer(runId, "review", { choice: "Revise" });
        assert.strictEqual(
          (yield* workflows.waitFor(runId, (r) => r.status === "completed")).result,
          2,
        );
      }).pipe(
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
