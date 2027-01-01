// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory fixtures for live file-drift hashing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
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
import {
  computeReviewRevisionHash,
  extractReviewCardData,
  WorkflowReviewHashError,
} from "./workflowReview.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

describe("workflowReview", () => {
  it.live(
    "enforces humanOnly, stamps provenance/digest, blocks approving drift, allows approves:false, and rehashes",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-review-"));
      const staged = NodePath.join(dir, "draft.txt");
      const pinned = NodePath.join(dir, "brief.txt");
      NodeFS.writeFileSync(staged, "GOOD");
      NodeFS.writeFileSync(pinned, "brief-1");

      const modes = ["no-human", "rehash", "revise", "narrow-producers"] as const;
      const cases = ["early", "late", "revert", "retry", "mutate"] as const;
      const enforced = { freshThread: true, enforcementTier: "host_enforced" } as const;
      const spoofed = {
        ...enforced,
        provenance: "blind_critic",
        coverage: "current",
        checkedRevisionHash: "fake",
      };
      const reviewCard = (producerSteps?: ReadonlyArray<string>) => ({
        version: 1,
        projectRoot: dir,
        summary: "Review draft",
        ...(producerSteps === undefined ? {} : { producerSteps: [...producerSteps] }),
        pinnedInputs: [{ path: "brief.txt" }, { path: "../escape.txt" }],
        items: [{ id: "i1", path: "draft.txt", label: "Draft", status: "changed" }],
        checks: [
          { label: "CLI", status: "fail", stepName: "cli-ok", provenance: "self_claim" },
          { label: "Critic", status: "pass", stepName: "critic", provenance: "self_claim" },
          { label: "Spoof", status: "pass", stepName: "draft", ...spoofed },
        ],
      });

      const coverage = reviewCard();
      const verdict = Schema.Struct({
        verdict: Schema.Literals(["pass", "warn", "fail"]),
        summary: Schema.String,
      });
      const wf = workflow(
        "review-wf",
        {
          version: 1,
          payload: Schema.Struct({
            mode: Schema.Literals([...modes, ...cases]),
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
            const script =
              mode === "mutate"
                ? "require('fs').appendFileSync('brief.txt','!')"
                : "process.exit(require('fs').readFileSync('draft.txt','utf8') === 'GOOD' ? 0 : 7)";
            const args = ["-e", script];
            yield* check("cli-ok", { command: process.execPath, args, cwd: dir, coverage });
            yield* agent("draft", { brief: "Make", project: "p1" });
            if (mode === "narrow-producers") {
              yield* agent("draft-claude", { brief: "Polish", project: "p1" });
            }
            const revise = () => agent("edit", { brief: "Revise", project: "p1" });
            if (mode === "late") yield* revise();
            yield* agent("critic", {
              brief: mode === "rehash" ? "Prior verdict: pass. Check draft." : mode,
              coverage,
              project: "p1",
              rolePolicy: { readOnly: true },
              excludeFamily: "gemini",
              returns: verdict,
            });
            if (mode === "early") yield* revise();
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

      const failed = new Set<string>();
      const agents = Layer.succeed(
        WorkflowAgents,
        WorkflowAgents.of({
          start: ({ origin, prompt }) =>
            Effect.sync(() => {
              const dead = (prompt === "retry" || prompt === "revert") && !failed.has(origin.runId);
              if (dead) failed.add(origin.runId);
              if (dead || origin.step === "edit" || prompt === "mutate")
                NodeFS.writeFileSync(staged, "FAIL");
              else if (prompt === "revert") NodeFS.writeFileSync(staged, "GOOD");
              return { threadId: `t:${origin.step}`, turnId: dead ? "dead" : "t1" };
            }),
          result: (turn) =>
            Effect.succeed(
              turn.threadId === "t:critic"
                ? {
                    ending: turn.turnId === "dead" ? "failed" : "completed",
                    detail: "",
                    reply: "Warn",
                    output: { verdict: "warn", summary: "Tighten crop" },
                    executedDriver: "claudeAgent",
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
        const checksFor = (runId: string) =>
          Effect.map(
            workflows.questions,
            (qs) => extractReviewCardData(qs.find((q) => q.runId === runId)?.request)!.checks!,
          );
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
        const ready = yield* workflows.waitFor(
          r1.runId,
          (r) => r.detail === "review" || r.status === "paused",
        );
        assert.strictEqual(ready.detail, "review");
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

        const [cli, critic, spoof] = yield* checksFor(r1.runId);
        assert.ok(cli);
        const current = { coverage: "current", checkedRevisionHash: initialHash } as const;
        assert.deepInclude(cli, current);
        assert.isUndefined(cli.enforcementTier);
        assert.deepInclude(critic!, { ...current, ...enforced });
        assert.deepInclude(spoof!, { coverage: "unknown", enforcementTier: "unknown" });
        assert.isUndefined(spoof?.freshThread);
        assert.isUndefined(spoof?.checkedRevisionHash);
        NodeFS.writeFileSync(staged, "FAIL");
        const driftErr = yield* Effect.flip(
          workflows.answer(r1.runId, "review", { choice: "Ship" }, Effect.succeed(human), {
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
        const historical = { ...cli, coverage: "earlier_version" as const };
        assert.deepStrictEqual((yield* checksFor(r1.runId))[0], historical);
        NodeFS.writeFileSync(staged, "GOOD");
        yield* workflows.rehashQuestion(r1.runId, "review", human);
        assert.deepStrictEqual((yield* checksFor(r1.runId))[0], cli);
        NodeFS.writeFileSync(staged, "FAIL");
        yield* workflows.rehashQuestion(r1.runId, "review", human);
        yield* workflows.answer(r1.runId, "review", { choice: "Ship" }, Effect.succeed(human), {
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
        assert.strictEqual((yield* store.listForRun(r2.runId))[0]?.exitCode, 7);
        const q2 = (yield* workflows.questions).find((q) => q.runId === r2.runId)!;
        const hash2 = (q2.request as { revisionHash?: string }).revisionHash!;
        NodeFS.writeFileSync(pinned, "brief-2");
        yield* workflows.answer(r2.runId, "review", { choice: "Revise" }, Effect.succeed(human), {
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
        assert.deepInclude(criticCheck!, enforced);

        const finalHashes = new Set<string>();
        for (const mode of cases) {
          NodeFS.writeFileSync(staged, "GOOD");
          const { runId } = yield* workflows.start("review-wf", { mode }, { idempotencyKey: mode });
          yield* workflows.waitFor(runId, (r) => r.detail === "review");
          const [command, reviewer] = yield* checksFor(runId);
          assert.strictEqual(reviewer?.provenance, "blind_critic");
          if (mode === "mutate" || mode === "revert") {
            const audits = yield* store.listForRun(runId);
            for (const c of mode === "mutate" ? [command, reviewer] : [reviewer]) {
              const row = audits.find((a) => a.stepName === c?.stepName);
              assert.deepInclude(row!, { mutatedDuringCheck: true, checkedRevisionHash: null });
              assert.strictEqual(c?.coverage, "unknown");
              assert.isUndefined(c?.checkedRevisionHash);
            }
          } else {
            const finalHash = yield* computeReviewRevisionHash(coverage);
            finalHashes.add(finalHash);
            const early = mode === "early";
            const expected = early ? command?.checkedRevisionHash : finalHash;
            assert.strictEqual(reviewer?.coverage, early ? "earlier_version" : "current", mode);
            assert.strictEqual(reviewer?.checkedRevisionHash, expected);
          }
        }
        assert.strictEqual(finalHashes.size, 1);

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
            workflows.answer(r3.runId, "review", { choice: "Ship" }, Effect.succeed(human), {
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
        const unbound = yield* store.listForRun(r4.runId);
        for (const name of ["cli-ok", "critic"]) {
          const row = unbound.find((a) => a.stepName === name)!;
          assert.deepInclude(row, { checkedRevisionHash: null, mutatedDuringCheck: false });
        }
        assert.strictEqual(
          text({ reason: "Import failed.", problem: "INTERNAL_DIAGNOSTIC_SENTINEL" }),
          "Import failed.",
        );
        assert.strictEqual(
          text({
            _tag: "WorkflowInputError",
            problem: "Could not read the run.",
            cause: new Error("RAW_SQL_LEAK"),
          }),
          "Could not read the run.",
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
