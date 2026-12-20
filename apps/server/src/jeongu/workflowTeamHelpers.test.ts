import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Api from "../workflows/api.ts";
import { StepFailed } from "../workflows/workflow.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { type AgentModel, WorkflowAgents } from "../workflows/WorkflowAgents.ts";

type StartIn = Parameters<WorkflowAgents["Service"]["start"]>[0];
const [isStep, isTeam] = [Schema.is(StepFailed), Schema.is(Api.WorkflowTeamError)];
const mkModel = (instanceId: string, model: string, id?: string): AgentModel => ({
  instanceId,
  model,
  ...(id ? { options: [{ id, value: "high" }] } : {}),
});
const [claude, gemini] = [
  mkModel("claudeAgent", "claude-opus-5-5", "effort"),
  mkModel("antigravity", "gemini-4-neon", "thought_level"),
];
const codeOf = <A, R>(eff: Effect.Effect<A, Api.WorkflowTeamError, R>) =>
  Effect.map(Effect.exit(eff), (ex) => {
    const e = Exit.isFailure(ex) ? Cause.squash(ex.cause) : null;
    return isTeam(e) ? e.code : "OK";
  });

it.live("BU-6a: Coordinator, RunContext-bound Warm Maker, and Gated Critic", () => {
  const starts: Array<StartIn> = [];
  let leaked: Api.WarmMakerThreadHandle | null = null;
  const wf = Api.workflow(
    "team-wf",
    {
      version: 1,
      payload: Schema.Literals(["happy", "cross-run", "gate-fail"]),
      returns: Schema.Json,
    },
    (mode, run) =>
      Effect.gen(function* () {
        const route = yield* Api.agent(
          "coord",
          Api.buildCoordinatorLaunch({ project: "ig", brief: "Route" }).agentOptions,
        );
        const mk = Api.buildWarmMakerStep;
        if (mode === "cross-run") {
          const tid = leaked!.threadId;
          return [
            yield* codeOf(mk({ brief: "R", thread: leaked! })),
            yield* codeOf(Api.bindWarmMakerThread({ threadId: tid })),
            yield* codeOf(mk({ brief: "R", thread: { runId: run.id, threadId: tid } })),
          ];
        }
        const m1 = yield* Api.agent(
          "m1",
          yield* mk({ project: "ig", brief: "D1", model: claude, stagingDir: "/s/r1" }),
        );
        leaked = yield* Api.bindWarmMakerThread(m1.thread);
        const m2 = yield* Api.agent("m2", yield* mk({ brief: "D2", thread: leaked }));
        const ck = yield* Api.check("cli", {
          command: process.execPath,
          args: ["-e", mode === "gate-fail" ? "process.exit(1)" : "0"],
          cwd: process.cwd(),
        });
        const checks = [{ label: "cli", result: ck }];
        const cr = (list: typeof checks, model: AgentModel) =>
          codeOf(
            Api.runGatedCritic<undefined, never, never>({
              checks: list,
              makerFamily: "claude",
              critic: { project: "ig", brief: "A", model },
            }),
          );
        const badOpt = { brief: "M", thread: leaked, stagingDir: "/s/r1" };
        const errors =
          mode === "happy"
            ? yield* Effect.all([
                codeOf(mk({ brief: "M", thread: leaked, rolePolicy: { writeRoots: ["/x"] } })),
                codeOf(mk(badOpt as unknown as Api.WarmMakerStepInput)),
                cr([], gemini),
                cr(checks, claude),
                cr(checks, mkModel("antigravity", "gemini-4-neon")),
              ])
            : [];
        const crit = yield* Api.runGatedCritic({
          checks,
          makerFamily: "claude",
          critic: { project: "ig", brief: "Audit", model: gemini },
          invoke: (l) => Api.agent("critic", l),
        });
        return {
          route: route.value.action,
          errors,
          reused: m1.thread.threadId === m2.thread.threadId,
          skipped: crit.skipped,
          failedChecks: [...crit.failedChecks],
          verdict: crit.skipped ? null : (crit.result?.value.verdict ?? null),
        };
      }).pipe(
        Effect.mapError((e) =>
          isStep(e) ? e : new StepFailed({ step: "team", reason: e.message }),
        ),
      ),
  );
  const outs: Record<string, Schema.Json> = {
    "t:coord": { action: "delegate", targetBot: "ig", brief: "Go", reason: "Fit" },
    "t:critic": { verdict: "pass", summary: "Clean" },
  };
  const agents = Layer.succeed(
    WorkflowAgents,
    WorkflowAgents.of({
      start: (i) => (
        starts.push(i),
        Effect.succeed({ threadId: i.thread ?? `t:${i.origin.step}`, turnId: `n:${starts.length}` })
      ),
      result: (t) =>
        Effect.succeed({
          ending: "completed" as const,
          detail: "",
          reply: "ok",
          output: outs[t.threadId],
        }),
      interrupt: () => Effect.succeed("ended"),
      humanWaitIntervals: () => Effect.succeed([]),
    }),
  );
  return Effect.gen(function* () {
    const fast = Api.buildCoordinatorLaunch({ project: "ig", brief: "F", preset: "fast-gemini" });
    assert.deepStrictEqual(
      [fast.providerInstanceId, fast.enforcementBadge],
      ["antigravity", "detect_and_stop"],
    );
    yield* runMigrations();
    const env = yield* WorkflowEngine.layer([wf]).pipe(
      Layer.provide(agents),
      Layer.provide(ProcessRunner.layer),
      Layer.build,
    );
    const wfs = Context.get(env, Workflows.Workflows);
    const run = (mode: "happy" | "cross-run" | "gate-fail", key: string) =>
      Effect.flatMap(wfs.start("team-wf", mode, { idempotencyKey: key }), (s) =>
        wfs.waitFor(s.runId, (r) => r.status === "completed"),
      );
    const by = (step: string) => starts.find((s) => s.origin.step === step)!;
    const eq = assert.deepStrictEqual;
    eq((yield* run("happy", "h1")).result, {
      route: "delegate",
      errors: [
        "IMMUTABLE_ROLE",
        "IMMUTABLE_THREAD_OPTION",
        "MISSING_CHECK",
        "CRITIC_FAMILY",
        "MISSING_EFFORT",
      ],
      reused: true,
      skipped: false,
      failedChecks: [],
      verdict: "pass",
    });
    eq(
      [by("m1").launch?.rolePolicy, by("m2").thread, by("m2").launch?.rolePolicy],
      [
        {
          writeRoots: ["/s/r1"],
          disallowedTools: ["Bash", "PowerShell"],
          allowWorkflowControl: false,
        },
        "t:m1",
        undefined,
      ],
    );
    eq([by("critic").excludeFamily, by("critic").launch?.rolePolicy?.readOnly], ["claude", true]);
    eq((yield* run("cross-run", "h2")).result, ["RUN_MISMATCH", "RUN_MISMATCH", "RUN_MISMATCH"]);
    const n = starts.length;
    const r3 = (yield* run("gate-fail", "h3")).result as {
      skipped: boolean;
      failedChecks: string[];
    };
    eq(
      [r3.skipped, r3.failedChecks, starts.slice(n).some((s) => s.origin.step === "critic")],
      [true, ["cli"], false],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
});
