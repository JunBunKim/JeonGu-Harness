import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runJeonGuMigrations } from "../jeongu/JeonGuMigrations.ts";
import { WorkflowRolePolicyStore } from "../jeongu/workflowRolePolicy.ts";
import * as DispatchPolicy from "../orchestration-v2/DispatchPolicy.ts";
import { replayAndBufferProjectedLiveEvents } from "../orchestration-v2/LiveStreamBudget.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { editRow, layerPolicyFile, makePolicyWriter } from "../../testkit/DispatchPolicyFixture.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { settleTurn } from "./workflowAgent.ts";
import { type AgentModel, WorkflowAgents } from "./WorkflowAgents.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

const projectId = ProjectId.make("project:wf-policy");
const provide = <I, S>(tag: Context.Service<I, S>, impl: unknown) => Layer.succeed(tag, impl as S);
const opt = (id: string, value: string) => [{ id, value }];

const makeProvider = (id: string, driver: string, slug: string, optId?: string, vals = [""]) => {
  const options = vals.map((v) => ({ id: v }));
  const capabilities = optId
    ? { optionDescriptors: [{ id: optId, type: "select", role: "reasoning", options }] }
    : null;
  return { instanceId: id, driver, models: [{ slug, capabilities }] } as unknown as ServerProvider;
};

const providers = [
  makeProvider("claudeAgent", "claudeAgent", "claude-opus-5-5", "effort", ["high", "xhigh"]),
  makeProvider("codex", "codex", "gpt-6.2-sol", "reasoningEffort", ["low", "ultra"]),
  makeProvider("antigravity", "antigravity", "gemini-4-neon", "thought_level", ["high"]),
  makeProvider("custom", "acp", "mystery-model-1"),
];

const getById = () => Effect.succeedSome({ id: projectId, workspaceRoot: "/tmp/wf" });
const getEnvironmentId = Effect.succeed(EnvironmentId.make("env-local"));
const recordReads: Array<ReadonlyArray<string>> = [];
const peerCalls: Array<string> = [];
const emptyThreads = provide(ThreadManagement.ThreadManagementService, {
  getThreadRecords: (_id: ThreadId, fields: ReadonlyArray<string>) =>
    Effect.sync(() => {
      recordReads.push(fields);
      return { runs: [], nodes: [], runtimeRequests: [], turnItems: [] };
    }),
});
const staticDeps = Layer.mergeAll(
  provide(ProjectService.ProjectService, { getById }),
  provide(ProviderRegistry.ProviderRegistry, { getProviders: Effect.succeed(providers) }),
  ServerSettings.layerTest(),
  provide(ServerEnvironment.ServerEnvironment, { getEnvironmentId }),
  provide(PeerMcpClient.PeerMcpClient, {
    call: ({ tool }: { readonly tool: string }) => {
      peerCalls.push(tool);
      return Effect.succeed({ threadId: "there", runId: "run:there" });
    },
  }),
  provide(PeerLinks.PeerLinks, {}),
  Layer.succeed(WorkflowForge, unavailable),
  provide(ThreadIssueService.ThreadIssueService, {}),
  NodeCrypto.layer,
);

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const storeLayer = WorkflowRolePolicyStore.layer.pipe(Layer.provideMerge(db), Layer.orDie);

const makeHarness = (policyLayer: Layer.Layer<never>, threads = emptyThreads) => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const launch = (input: ThreadLaunch.ThreadLaunchInput) =>
    Effect.sync(() => {
      launched.push(input);
      const id = RunId.make(`run:${input.threadId}`);
      const runs = [{ id, userMessageId: input.initialMessage?.messageId }];
      return { threadId: input.threadId, resumed: false, projection: { runs } };
    });
  const deps = Layer.mergeAll(
    policyLayer,
    threads,
    storeLayer,
    provide(ThreadLaunch.ThreadLaunchService, { launch, prepareRun: () => Effect.void }),
    staticDeps,
  );
  const layer = WorkflowAgentThreads.layer.pipe(Layer.provide(deps), Layer.merge(storeLayer));
  return { launched, layer };
};

const baseStep = {
  origin: { runId: "r", workflow: "wf", step: "s" },
  title: "wf",
  prompt: "Work.",
  outputSchema: undefined,
  project: projectId,
  environment: undefined,
  thread: undefined,
};
const step = (key: string, model: AgentModel, excludeFamily?: string) => ({
  ...baseStep,
  key,
  model,
  ...(excludeFamily ? { excludeFamily } : {}),
});

it.effect.each([
  { source: "runtime", left: 0, race: false },
  { source: "secret", left: 1, race: true },
  { source: "proposal", left: 10, race: true },
  { source: "runtime", left: 100, race: true },
  { source: "proposal", left: 1_000, race: false },
])("expires $left ms after a $source answer (during read: $race)", ({ source, left, race }) =>
  Effect.gen(function* () {
    const threadId = "thread";
    const turn = { threadId, turnId: "run" };
    const startedAt = DateTime.makeUnsafe(2_000 - left);
    const answeredAt = DateTime.makeUnsafe(race ? 2_000 : 2_100);
    const request = (answered: boolean) => ({
      nodeId: "node",
      kind: "user_input",
      createdAt: startedAt,
      status: answered ? "resolved" : "pending",
      resolvedAt: answered ? answeredAt : null,
    });
    const item = (answered: boolean) =>
      source === "secret"
        ? {
            type: "secret_request",
            runId: turn.turnId,
            startedAt,
            secretStatus: answered ? "saved" : "pending",
            completedAt: answered ? answeredAt : null,
          }
        : {
            type: "system_notice",
            startedAt,
            proposalCard: answered
              ? { decision: "approved", decidedAt: DateTime.formatIso(answeredAt) }
              : { decision: "pending" },
          };
    const answer = {
      sequence: 2,
      event:
        source === "runtime"
          ? { type: "runtime-request.updated", payload: request(true) }
          : { type: "turn-item.updated", payload: item(true) },
    };
    const live = yield* PubSub.unbounded<typeof answer>();
    const resumed = yield* Deferred.make<void>();
    let sequence = 1;
    let reads = 0;
    const threads = provide(ThreadManagement.ThreadManagementService, {
      getThreadShell: () => Effect.succeed({ projectId }),
      waitForThread: () => Effect.never,
      interruptThread: () => Effect.succeed({ type: "interrupt_requested" }),
      getThreadEventSequence: () => Effect.sync(() => sequence),
      getThreadRecords: () =>
        Effect.gen(function* () {
          reads++;
          const answered = sequence === answer.sequence;
          const snapshot = {
            runs: [{ id: turn.turnId, status: "running" }],
            nodes: [{ id: "node", runId: turn.turnId }],
            runtimeRequests: source === "runtime" ? [request(answered)] : [],
            turnItems: source === "runtime" ? [] : [item(answered)],
          };
          if (answered) yield* Deferred.succeed(resumed, undefined);
          if (race) sequence = answer.sequence;
          return snapshot;
        }),
      streamStoredEventsFrom: (input: { threadId: string; afterSequence: number }) =>
        replayAndBufferProjectedLiveEvents({
          subscribe: PubSub.subscribe(live),
          afterSequence: input.afterSequence,
          latestSequence: Effect.sync(() => sequence),
          replay: (through) =>
            input.afterSequence < 2 && through >= 2 ? Stream.succeed(answer) : Stream.empty,
          filter: () => input.threadId === threadId,
          project: (event) => event,
        }),
    });
    const { layer } = makeHarness(DispatchPolicy.layerUncheckedForTest, threads);
    const worker = yield* settleTurn({
      agent: {
        step: "s",
        turn,
        startedAt: 0,
        timeoutMs: 2_000,
        maxPauseMs: 60_000,
        owesOutput: false,
        onFailure: "return",
      },
    }).pipe(Effect.provide(layer), Effect.forkChild);
    yield* TestClock.adjust(2_000);
    if (!race) {
      yield* TestClock.adjust(100);
      assert.strictEqual(reads, 1);
      sequence = answer.sequence;
      yield* PubSub.publish(live, answer);
    }
    yield* Deferred.await(resumed);
    if (left > 0) {
      yield* TestClock.adjust(left - 1);
      assert.isUndefined(worker.pollUnsafe());
      yield* TestClock.adjust(1);
    }
    const end = yield* Fiber.join(worker);
    assert.strictEqual("result" in end && end.result.ending, "stopped");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("WorkflowAgentThreads enforces fail-closed DispatchPolicy and excludeFamily", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "wf-policy-" });
    const policyPath = path.join(dir, "orchestration-policy.json");
    const { launched, layer } = makeHarness(layerPolicyFile(policyPath));
    const opus: AgentModel = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
    const opusHigh: AgentModel = { ...opus, options: opt("effort", "high") };
    const sol: AgentModel = { instanceId: "codex", model: "gpt-6.2-sol" };
    const solLow: AgentModel = { ...sol, options: opt("reasoningEffort", "low") };
    const gemini: AgentModel = {
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: opt("thought_level", "high"),
    };
    const custom: AgentModel = { instanceId: "custom", model: "mystery-model-1" };
    yield* Effect.gen(function* () {
      const agents = yield* WorkflowAgents;
      const fail = (k: string, m: AgentModel, ex?: string) =>
        agents.start(step(k, m, ex)).pipe(Effect.flip);
      yield* agents.start(step("fresh", sol));
      const linkedLaunch = { ...step("linked", opus), environment: "env-remote" };
      const linkedSteps = [linkedLaunch, { ...linkedLaunch, thread: "there" }];
      yield* Effect.forEach(linkedSteps, agents.start);
      yield* fs.writeFileString(policyPath, "{bad");
      assert.include((yield* fail("inv", sol)).reason, "fail-closed");
      assert.lengthOf(launched, 1);

      const editOpus = {
        defaultEffort: null,
        requireExplicitEffort: true,
        allowedEfforts: ["high", "xhigh"],
      };
      yield* makePolicyWriter(policyPath)((raw) => editRow(raw, "claude-opus-5-5", editOpus));
      assert.include((yield* fail("o1", opus)).reason, "needs an explicit effort");
      // The linked environment holds the step to its own policy.
      yield* Effect.forEach(linkedSteps, agents.start);
      assert.include((yield* fail("s1", solLow)).reason, 'only at reasoningEffort "ultra"');
      yield* agents.start(step("s2", sol));
      assert.deepStrictEqual(
        launched.at(-1)?.modelSelection.options,
        opt("reasoningEffort", "ultra"),
      );
      yield* agents.start(step("o2", opusHigh));
      assert.deepStrictEqual(launched.at(-1)?.modelSelection.options, opt("effort", "high"));

      assert.include((yield* fail("f1", opusHigh, "anthropic")).reason, 'excluded family "claude"');
      assert.include((yield* fail("f2", custom, "anthropic")).reason, "unrecognized family");
      yield* agents.start(step("f3", gemini, "anthropic"));
      assert.strictEqual(launched.at(-1)?.modelSelection.model, "gemini-4-neon");
      const remoteSame = yield* agents
        .start({ ...step("rf1", opusHigh, "anthropic"), environment: "env-remote" })
        .pipe(Effect.flip);
      assert.include(remoteSame.reason, 'excluded family "claude"');
      const remoteOmitted = yield* agents
        .start({
          ...baseStep,
          key: "rf2",
          model: undefined,
          excludeFamily: "anthropic",
          environment: "env-remote",
        })
        .pipe(Effect.flip);
      assert.include(remoteOmitted.reason, "requires an explicit `model`");

      yield* runJeonGuMigrations();
      const rp = { readOnly: true, writeRoots: ["drafts/"], allowDelegation: false } as const;
      const launch = { interactionMode: "default" as const, rolePolicy: rp };
      const rErr = yield* agents
        .start({ ...step("r", opusHigh), environment: "env-remote", launch })
        .pipe(Effect.flip);
      assert.include(rErr.reason, "linked");
      const nonClaude = yield* agents
        .start({ ...step("nc", gemini), launch: { rolePolicy: { writeRoots: ["drafts/"] } } })
        .pipe(Effect.flip);
      assert.include(nonClaude.reason, "claudeAgent");
      const turn = yield* agents.start({ ...step("l", opusHigh), launch });
      assert.strictEqual(launched.at(-1)?.interactionMode, "plan");
      const stored = yield* (yield* WorkflowRolePolicyStore).get(ThreadId.make(turn.threadId));
      assert.deepStrictEqual(stored, { ...rp, writeRoots: ["/tmp/wf/drafts"] });
      assert.deepStrictEqual(
        [
          yield* agents.humanWaitIntervals(turn, 1_000),
          yield* agents.humanWaitIntervals({ ...turn, environment: "env-remote" }, 1_000),
          recordReads,
        ],
        [[], [], [["runs", "nodes", "runtimeRequests", "turnItems"]]],
      );

      yield* fs.remove(policyPath);
      for (const linkedStep of linkedSteps) {
        assert.include((yield* Effect.flip(agents.start(linkedStep))).reason, "fail-closed");
      }
      const reached = ["t3_thread_launch", "t3_thread_send"];
      assert.deepStrictEqual(peerCalls, [...reached, ...reached]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
