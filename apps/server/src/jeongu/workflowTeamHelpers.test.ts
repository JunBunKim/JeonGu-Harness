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
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";

type StartIn = Parameters<WorkflowAgents["Service"]["start"]>[0];
const [isStep, isTeam] = [Schema.is(StepFailed), Schema.is(Api.WorkflowTeamError)];
const mkM = (instanceId: string, model: string, id?: string, value?: string) =>
  id && value ? { instanceId, model, options: [{ id, value }] } : { instanceId, model };
const [claude, gemini] = [
  mkM("claudeAgent", "claude-opus-5-5", "effort", "high"),
  mkM("antigravity", "gemini-4-neon", "thought_level", "high"),
];
const errOf = <A, R>(eff: Effect.Effect<A, Api.WorkflowTeamError, R>) =>
  Effect.map(Effect.exit(eff), (ex) => {
    const e = Exit.isFailure(ex) ? Cause.squash(ex.cause) : null;
    return isTeam(e) ? `${e.code}:${e.subject}` : "OK";
  });
const okStep = <A, R>(step: string, eff: Effect.Effect<A, Api.WorkflowTeamError | StepFailed, R>) =>
  Effect.mapError(eff, (e) => (isStep(e) ? e : new StepFailed({ step, reason: e.message })));
const done = (executedModel: string, executedFamily: string, output?: Schema.Json) => ({
  ending: "completed" as const,
  detail: "",
  reply: "ok",
  executedModel,
  executedFamily,
  ...(output ? { output } : {}),
});
const WARN = { exitCode: 1, passed: false, stdout: "", stderr: "", timedOut: false };
const RO = { readOnly: true, allowDelegation: false, allowWorkflowControl: false };

it.live("BU-6a: Coordinator, RunContext-bound Warm Maker, and Gated Critic", () => {
  const starts: Array<StartIn> = [];
  let leaked: Api.WarmMakerThreadHandle | null = null;
  const Mode = Schema.Struct({ mode: Schema.Literals(["happy", "cross-run", "gate-fail"]) });
  const wf = Api.workflow(
    "team-wf",
    { version: 1, payload: Mode, returns: Schema.Json },
    ({ mode }) =>
      Effect.gen(function* () {
        const cDef = Api.buildCoordinatorLaunch({ project: "ig", brief: "Route" });
        const cFast = Api.buildCoordinatorLaunch({
          project: "ig",
          brief: "F",
          preset: "fast-gemini",
        });
        const route = yield* Api.agent("coord", cDef.agentOptions);
        if (mode === "cross-run") {
          return {
            mismatch: yield* errOf(Api.buildWarmMakerStep({ brief: "R", thread: leaked! })),
          };
        }
        const mk = Api.buildWarmMakerStep;
        const m1 = yield* Api.agent(
          "m1",
          yield* okStep(
            "m1",
            mk({ project: "ig", brief: "D1", model: claude, stagingDir: "/s/r1" }),
          ),
        );
        leaked = yield* Api.bindWarmMakerThread(m1.thread);
        const m2 = yield* Api.agent("m2", yield* okStep("m2", mk({ brief: "D2", thread: leaked })));
        const ck = yield* Api.check("cli", {
          command: process.execPath,
          args: ["-e", mode === "gate-fail" ? "process.exit(1)" : "0"],
          cwd: process.cwd(),
        });
        const checks = [{ label: "cli", result: ck }];
        const cr = (model: ReturnType<typeof mkM>) =>
          errOf(
            Api.runGatedCritic<undefined, never, never>({
              checks,
              makerFamily: "claude",
              critic: { project: "ig", brief: "A", model },
            }),
          );
        const badOpt = {
          brief: "M",
          thread: leaked,
          project: "p2",
        } as unknown as Api.WarmMakerStepInput;
        const errors =
          mode === "happy"
            ? [
                yield* errOf(
                  mk({
                    project: "ig",
                    brief: "D",
                    model: mkM("claudeAgent", "claude-opus-5-5"),
                    stagingDir: "/s/r1",
                  }),
                ),
                yield* errOf(
                  mk({ brief: "M", thread: leaked, rolePolicy: { writeRoots: ["/x"] } }),
                ),
                yield* errOf(mk(badOpt)),
                yield* cr(claude),
                yield* cr(mkM("antigravity", "gemini-4-neon")),
              ]
            : [];
        const crit = yield* okStep(
          "critic",
          Api.runGatedCritic({
            checks: [...checks, { label: "w", result: WARN, blocking: false }],
            makerFamily: "claude",
            critic: { project: "ig", brief: "Audit", model: gemini },
            invoke: (l) => Api.agent("critic", l),
          }),
        );
        return {
          badges: [cDef.enforcementBadge, cFast.enforcementBadge],
          fastCopy: cFast.enforcementCopy,
          route: route.value.action,
          errors,
          reused: m1.thread.threadId === m2.thread.threadId,
          skipped: crit.skipped,
          failedChecks: [...crit.failedChecks],
          verdict: crit.skipped ? null : (crit.result?.value.verdict ?? null),
        };
      }),
  );
  const routeOut = { action: "delegate", targetBot: "ig", brief: "Go", reason: "Fit" };
  const verdictOut = { verdict: "pass", summary: "Clean" };
  const agents = Layer.succeed(
    WorkflowAgents,
    WorkflowAgents.of({
      start: (i) => {
        starts.push(i);
        return Effect.succeed({
          threadId: i.thread ?? `t:${i.origin.step}`,
          turnId: `n:${starts.length}`,
        });
      },
      result: (t) =>
        Effect.succeed(
          t.threadId === "t:coord"
            ? done("claude-sonnet-5-5", "claude", routeOut)
            : t.threadId === "t:critic"
              ? done("gemini-4-neon", "gemini", verdictOut)
              : done("claude-opus-5-5", "claude"),
        ),
      interrupt: () => Effect.succeed("ended"),
      humanWaitIntervals: () => Effect.succeed([]),
    }),
  );
  const layers = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    NodeServices.layer,
    NodeCrypto.layer,
  );
  return Effect.gen(function* () {
    yield* runMigrations();
    const env = yield* WorkflowEngine.layer([wf]).pipe(
      Layer.provide(agents),
      Layer.provide(ProcessRunner.layer),
      Layer.build,
    );
    const wfs = Context.get(env, Workflows.Workflows);
    const run = (mode: "happy" | "cross-run" | "gate-fail", key: string) =>
      Effect.flatMap(wfs.start("team-wf", { mode }, { idempotencyKey: key }), (s) =>
        wfs.waitFor(s.runId, (r) => r.status === "completed"),
      );
    const d1 = yield* run("happy", "h1");
    assert.deepStrictEqual(d1.result, {
      badges: ["host_enforced", "detect_and_stop"],
      fastCopy: "Detect-and-stop (after the fact): a write can land before the cancel takes effect",
      route: "delegate",
      errors: [
        "MISSING_EFFORT:maker:claude-opus-5-5",
        "IMMUTABLE_ROLE:t:m1",
        "IMMUTABLE_THREAD_OPTION:project",
        "CRITIC_FAMILY:claude-opus-5-5",
        "MISSING_EFFORT:critic:gemini-4-neon",
      ],
      reused: true,
      skipped: false,
      failedChecks: [],
      verdict: "pass",
    });
    const by = (step: string) => starts.find((s) => s.origin.step === step)!;
    assert.deepStrictEqual(by("m1").launch?.rolePolicy, {
      writeRoots: ["/s/r1"],
      disallowedTools: ["Bash", "PowerShell"],
      allowWorkflowControl: false,
    });
    assert.deepStrictEqual([by("m2").thread, by("m2").launch?.rolePolicy], ["t:m1", undefined]);
    assert.deepStrictEqual(
      [by("critic").excludeFamily, by("critic").launch?.rolePolicy],
      ["claude", RO],
    );
    const d2 = yield* run("cross-run", "h2");
    assert.strictEqual(
      (d2.result as { mismatch: string }).mismatch,
      `RUN_MISMATCH:${d2.runId}!=${d1.runId}`,
    );
    const n = starts.length;
    const d3 = yield* run("gate-fail", "h3");
    const r3 = d3.result as { skipped: boolean; failedChecks: string[] };
    assert.deepStrictEqual(
      [r3.skipped, r3.failedChecks, starts.slice(n).some((s) => s.origin.step === "critic")],
      [true, ["cli"], false],
    );
  }).pipe(Effect.scoped, Effect.provide(layers));
});
