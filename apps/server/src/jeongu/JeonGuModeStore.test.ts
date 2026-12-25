// oxlint-disable effecttsgo/node-builtin-import -- reads MCP source files and verifies temp state artifacts on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as JeonGuModeStore from "./JeonGuModeStore.ts";

const MCP_DIR = NodePath.join(import.meta.dirname, "..", "mcp");

const listTsSources = (dir: string): Array<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return listTsSources(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });

const makeTestLayer = (baseDir: string) =>
  JeonGuModeStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(NodeServices.layer),
  );

const humanProvenance: JeonGuModeStore.JeonguTurnProvenance = {
  createdBy: "user",
  creationSource: "web",
};

describe("JeonGuModeStore", () => {
  it("keeps mode directives compact (<= 180 UTF-8 bytes)", () => {
    for (const directive of [
      JeonGuModeStore.INTERROGATE_DIRECTIVE,
      JeonGuModeStore.GUARDED_DIRECTIVE,
      JeonGuModeStore.DIRECT_DIRECTIVE,
    ]) {
      assert.isAtMost(Buffer.byteLength(directive, "utf8"), 180);
    }
  });

  it.effect(
    "persists sticky/one-shot modes across restarts and keeps the interrogate state JSON in step",
    () =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-modes-"));
        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");
        const stateFile = NodePath.join(
          baseDir,
          "userdata",
          JeonGuModeStore.JEONGU_INTERROGATE_STATE_FILENAME,
        );
        try {
          yield* Effect.gen(function* () {
            const store = yield* JeonGuModeStore.JeonGuModeStore;
            assert.deepStrictEqual(yield* store.get(threadA), {
              threadId: threadA,
              stickyGovernance: "guarded",
              oneShotGovernance: null,
              interrogate: false,
            });
            assert.deepStrictEqual(
              yield* store.set({
                threadId: threadA,
                stickyGovernance: "direct",
                oneShotGovernance: "guarded",
              }),
              {
                threadId: threadA,
                stickyGovernance: "direct",
                oneShotGovernance: "guarded",
                interrogate: false,
              },
            );
            for (const threadId of [threadA, threadB]) {
              yield* store.recordInterrogate({ threadId, interrogate: true });
            }
          }).pipe(Effect.provide(makeTestLayer(baseDir)));

          assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(stateFile, "utf8")), {
            threads: { [threadA]: true, [threadB]: true },
          });

          // Reopen store in a fresh layer to verify SQLite durability and state-file clearing.
          yield* Effect.gen(function* () {
            const store = yield* JeonGuModeStore.JeonGuModeStore;
            assert.deepStrictEqual(yield* store.get(threadA), {
              threadId: threadA,
              stickyGovernance: "direct",
              oneShotGovernance: "guarded",
              interrogate: true,
            });
            // Spending the one-shot choice must not lift the saved read-only mode.
            const spent = yield* store.prepareTurn({
              threadId: threadA,
              runId: RunId.make("default-a"),
              provenance: humanProvenance,
              interactionMode: "default",
              slashCommand: false,
            });
            assert.isTrue(spent.consumedOneShot);
            assert.isTrue((yield* store.get(threadA)).interrogate);
            yield* store.recordInterrogate({ threadId: threadA, interrogate: false });
          }).pipe(Effect.provide(makeTestLayer(baseDir)));

          assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(stateFile, "utf8")), {
            threads: { [threadB]: true },
          });
        } finally {
          NodeFS.rmSync(baseDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "preserves 1x across retries of the same run, reverts on the next run, and ignores non-qualifying turns",
    () =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-oneshot-"));
        const threadId = ThreadId.make("thread-oneshot");
        try {
          yield* Effect.gen(function* () {
            const store = yield* JeonGuModeStore.JeonGuModeStore;
            yield* store.set({
              threadId,
              stickyGovernance: "guarded",
              oneShotGovernance: "direct",
            });

            const blockedCases: ReadonlyArray<{
              readonly label: string;
              readonly provenance: JeonGuModeStore.JeonguTurnProvenance;
              readonly interactionMode?: "default" | "plan";
              readonly slashCommand?: boolean;
            }> = [
              { label: "slash command", provenance: humanProvenance, slashCommand: true },
              { label: "interrogate plan", provenance: humanProvenance, interactionMode: "plan" },
              {
                label: "scheduled task",
                provenance: {
                  ...humanProvenance,
                  scheduledTaskId: ScheduledTaskId.make("sched-1"),
                },
              },
              {
                label: "notification",
                provenance: { ...humanProvenance, notification: { kind: "t" } },
              },
              {
                label: "agent sender thread",
                provenance: { ...humanProvenance, senderThreadId: ThreadId.make("parent-1") },
              },
              {
                label: "linked sender",
                provenance: {
                  ...humanProvenance,
                  linkedSender: { threadId: "t", environmentId: "e" },
                },
              },
              { label: "agent actor", provenance: { createdBy: "agent", creationSource: "mcp" } },
              { label: "mcp source", provenance: { createdBy: "user", creationSource: "mcp" } },
              {
                label: "restart continuation",
                provenance: {
                  ...humanProvenance,
                  restartContinuationOfRunId: RunId.make("run-prev"),
                },
              },
              {
                label: "usage limit continuation",
                provenance: {
                  ...humanProvenance,
                  usageLimitContinuationOfRunId: RunId.make("run-prev"),
                },
              },
              {
                label: "delegated subagent child",
                provenance: { ...humanProvenance, relationshipToParent: "subagent" },
              },
            ];

            for (const [index, testCase] of blockedCases.entries()) {
              const prepared = yield* store.prepareTurn({
                threadId,
                runId: RunId.make(`blocked-${index}`),
                provenance: testCase.provenance,
                interactionMode: testCase.interactionMode ?? "default",
                slashCommand: testCase.slashCommand ?? false,
              });
              assert.strictEqual(prepared.effectiveGovernance, "guarded", testCase.label);
              assert.strictEqual(prepared.consumedOneShot, false, testCase.label);
              const expectedDirective = testCase.slashCommand
                ? ""
                : testCase.interactionMode === "plan"
                  ? JeonGuModeStore.INTERROGATE_DIRECTIVE
                  : JeonGuModeStore.GUARDED_DIRECTIVE;
              assert.strictEqual(prepared.directive, expectedDirective, testCase.label);
            }

            assert.strictEqual((yield* store.get(threadId)).oneShotGovernance, "direct");

            const run1 = RunId.make("run-human-1");
            const firstAttempt = yield* store.prepareTurn({
              threadId,
              runId: run1,
              provenance: humanProvenance,
              interactionMode: "default",
              slashCommand: false,
            });
            assert.deepStrictEqual(firstAttempt, {
              effectiveGovernance: "direct",
              consumedOneShot: true,
              directive: JeonGuModeStore.DIRECT_DIRECTIVE,
            });
            // Public state clears 1x immediately while retaining the run binding for retries.
            assert.strictEqual((yield* store.get(threadId)).oneShotGovernance, null);

            // Retrying or steering-restarting the same run still gets Direct.
            const retrySameRun = yield* store.prepareTurn({
              threadId,
              runId: run1,
              provenance: humanProvenance,
              interactionMode: "default",
              slashCommand: false,
            });
            assert.deepStrictEqual(retrySameRun, {
              effectiveGovernance: "direct",
              consumedOneShot: false,
              directive: JeonGuModeStore.DIRECT_DIRECTIVE,
            });

            // A new qualifying human run reverts to sticky Guarded.
            const nextRun = yield* store.prepareTurn({
              threadId,
              runId: RunId.make("run-human-2"),
              provenance: humanProvenance,
              interactionMode: "default",
              slashCommand: false,
            });
            assert.deepStrictEqual(nextRun, {
              effectiveGovernance: "guarded",
              consumedOneShot: false,
              directive: JeonGuModeStore.GUARDED_DIRECTIVE,
            });

            // Sticky Direct persists across human turns but falls back to Guarded on continuations.
            yield* store.set({ threadId, stickyGovernance: "direct" });
            assert.strictEqual(
              (yield* store.prepareTurn({
                threadId,
                runId: RunId.make("run-sticky-1"),
                provenance: humanProvenance,
                interactionMode: "default",
                slashCommand: false,
              })).effectiveGovernance,
              "direct",
            );
            assert.strictEqual(
              (yield* store.prepareTurn({
                threadId,
                runId: RunId.make("run-cont-1"),
                provenance: {
                  ...humanProvenance,
                  restartContinuationOfRunId: RunId.make("run-sticky-1"),
                },
                interactionMode: "default",
                slashCommand: false,
              })).effectiveGovernance,
              "guarded",
            );
          }).pipe(Effect.provide(makeTestLayer(baseDir)));
        } finally {
          NodeFS.rmSync(baseDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("confirms Interrogate only when the save finished, and only for Antigravity", () =>
    Effect.gen(function* () {
      const storeThat = (recordInterrogate: Effect.Effect<never>) =>
        Option.some({ recordInterrogate: () => recordInterrogate });
      const confirm = (
        store: Parameters<typeof JeonGuModeStore.confirmInterrogate>[0],
        interactionMode: "plan" | "default",
        driver = "antigravity",
      ) =>
        Effect.exit(
          JeonGuModeStore.confirmInterrogate(store, {
            threadId: ThreadId.make("thread-confirm"),
            driver: ProviderDriverKind.make(driver),
            interactionMode,
          }),
        );
      const broken = storeThat(Effect.die("database is gone"));
      for (const store of [Option.none(), broken]) {
        const refused = yield* Effect.flip(yield* confirm(store, "plan"));
        assert.strictEqual(refused._tag, "InterrogateUnconfirmedError");
        assert.isTrue(Exit.isSuccess(yield* confirm(store, "default")));
        assert.isTrue(Exit.isSuccess(yield* confirm(store, "plan", "codex")));
      }
      // Stopping the turn is not a refusal.
      const stopped = yield* confirm(storeThat(Effect.interrupt), "plan");
      assert.isTrue(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause));
    }),
  );

  it("enforces human-only RPC scopes and never exposes jeonguMode over MCP", () => {
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.jeonguModeSet],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      RPC_REQUIRED_SCOPES[WS_METHODS.jeonguModeSet],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(RPC_REQUIRED_SCOPES[WS_METHODS.jeonguModeGet], AuthOrchestrationReadScope);

    const mcpOffenders = listTsSources(MCP_DIR).filter((file) =>
      /jeonguMode|JeonGuModeStore/u.test(NodeFS.readFileSync(file, "utf8")),
    );
    assert.deepStrictEqual(mcpOffenders, []);
  });
});
