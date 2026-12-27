// oxlint-disable effecttsgo/node-builtin-import -- disposable workspace assertions for team workflow E2E proof.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Api from "../workflows/api.ts";
import { StepFailed } from "../workflows/workflow.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import type { CheckResult } from "../workflows/workflowAgent.ts";
import { type AgentModel, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { WorkflowStepAuditStore } from "./workflowStepAudit.ts";

type StartIn = Parameters<WorkflowAgents["Service"]["start"]>[0];
const [isStep, isTeam] = [Schema.is(StepFailed), Schema.is(Api.WorkflowTeamError)];
const mkModel = (instanceId: string, model: string, id?: string): AgentModel => ({
  instanceId,
  model,
  ...(id ? { options: [{ id, value: "high" }] } : {}),
});
const claude = mkModel("claudeAgent", "claude-opus-5-5", "effort");
const gemini = mkModel("antigravity", "gemini-4-neon", "thought_level");
const codeOf = <A, R>(eff: Effect.Effect<A, Api.WorkflowTeamError, R>) =>
  Effect.map(Effect.exit(eff), (ex) => {
    const e = Exit.isFailure(ex) ? Cause.squash(ex.cause) : null;
    return isTeam(e) ? e.code : "OK";
  });
const OUTS: Record<string, Schema.Json> = {
  "t:coord": { action: "delegate", targetBot: "ig", brief: "Go", reason: "Fit" },
  "t:critic": { verdict: "pass", summary: "Clean" },
};
const DB = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeServices.layer,
  NodeCrypto.layer,
);

it.live("BU-6a: Coordinator, RunContext-bound Warm Maker, and Gated Critic", () => {
  const starts: Array<StartIn> = [];
  let leaked: Api.WarmMakerThreadHandle | null = null;
  let stalePass: CheckResult | null = null;
  const wf = Api.workflow(
    "team-wf",
    {
      version: 1,
      payload: Schema.Literals(["happy", "cross-run", "gate-fail"]),
      returns: Schema.Json,
    },
    (mode, run) =>
      Effect.gen(function* () {
        const mk = Api.buildWarmMakerStep;
        const cr = (
          list: ReadonlyArray<{ stepName: string; label?: string; result?: CheckResult }>,
          model: AgentModel,
        ) =>
          codeOf(
            Api.runGatedCritic<undefined, never, never>({
              checks: list,
              makerFamily: "claude",
              critic: { project: "ig", brief: "A", model },
            }),
          );
        const route = yield* Api.agent(
          "coord",
          Api.buildCoordinatorLaunch({ project: "ig", brief: "Route" }).agentOptions,
        );
        if (mode === "cross-run") {
          const tid = leaked!.threadId;
          const inh = yield* Api.agent("inh", { brief: "Inherit", thread: { threadId: tid } });
          return yield* Effect.all([
            codeOf(mk({ brief: "R", thread: leaked! })),
            codeOf(Api.bindWarmMakerThread(inh.thread)),
            codeOf(mk({ brief: "R", thread: { runId: run.id, threadId: tid } })),
            cr([{ stepName: "cli", result: stalePass! }], gemini),
          ]);
        }
        const base = { project: "ig", brief: "D1", model: claude, stagingDir: "/s/r1" };
        const m1 = yield* Api.agent(
          "m1",
          yield* mk({ ...base, rolePolicy: { allowDelegation: false } }),
        );
        leaked = yield* Api.bindWarmMakerThread(m1.thread);
        const m2 = yield* Api.agent("m2", yield* mk({ brief: "D2", thread: leaked }));
        const ck = yield* Api.check("cli", {
          command: process.execPath,
          args: ["-e", mode === "gate-fail" ? "process.exit(1)" : "0"],
          cwd: process.cwd(),
        });
        if (mode === "happy") stalePass = ck;
        const checks = [{ stepName: "cli", label: "cli", result: stalePass ?? ck }];
        const errors =
          mode === "happy"
            ? yield* Effect.all([
                codeOf(mk({ brief: "M", thread: leaked, rolePolicy: { writeRoots: ["/x"] } })),
                codeOf(mk({ brief: "M", thread: leaked, stagingDir: "/s/r1" } as never)),
                codeOf(mk({ ...base, rolePolicy: { writeRoots: ["/other"] } })),
                codeOf(mk({ ...base, rolePolicy: { allowWorkflowControl: true } })),
                cr([], gemini),
                cr([{ stepName: "missing", result: ck }], gemini),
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
  const agents = Layer.succeed(
    WorkflowAgents,
    WorkflowAgents.of({
      start: (i) => (
        starts.push(i),
        Effect.succeed({ threadId: i.thread ?? `t:${i.origin.step}`, turnId: `n:${starts.length}` })
      ),
      result: (t) =>
        Effect.succeed({ ending: "completed", detail: "", reply: "ok", output: OUTS[t.threadId] }),
      interrupt: () => Effect.succeed("ended"),
      humanWaitIntervals: () => Effect.succeed([]),
    }),
  );
  return Effect.gen(function* () {
    const eq = assert.deepStrictEqual;
    const fast = Api.buildCoordinatorLaunch({ project: "ig", brief: "F", preset: "fast-gemini" });
    eq([fast.providerInstanceId, fast.enforcementBadge], ["antigravity", "detect_and_stop"]);
    yield* runMigrations();
    const env = yield* WorkflowEngine.layer([wf]).pipe(
      Layer.provide(Layer.mergeAll(agents, ProcessRunner.layer, WorkflowStepAuditStore.layer)),
      Layer.build,
    );
    const wfs = Context.get(env, Workflows.Workflows);
    const run = (mode: "happy" | "cross-run" | "gate-fail", key: string) =>
      Effect.flatMap(wfs.start("team-wf", mode, { idempotencyKey: key }), (s) =>
        wfs.waitFor(s.runId, (r) => r.status === "completed"),
      );
    const by = (step: string) => starts.find((s) => s.origin.step === step)!;
    const expectErrors =
      "IMMUTABLE_ROLE IMMUTABLE_THREAD_OPTION UNSAFE_POLICY UNSAFE_POLICY MISSING_CHECK MISSING_CHECK CRITIC_FAMILY MISSING_EFFORT".split(
        " ",
      );
    eq((yield* run("happy", "h1")).result, {
      route: "delegate",
      errors: expectErrors,
      reused: true,
      skipped: false,
      failedChecks: [],
      verdict: "pass",
    });
    const crStep = by("critic");
    eq(by("m1").launch?.rolePolicy, {
      allowDelegation: false,
      writeRoots: ["/s/r1"],
      disallowedTools: ["Bash", "PowerShell"],
      allowWorkflowControl: false,
    });
    eq(
      [by("m2").thread, by("m2").launch?.rolePolicy, crStep.excludeFamily],
      ["t:m1", undefined, "claude"],
    );
    assert.isTrue(crStep.launch?.rolePolicy?.readOnly);
    assert.isTrue(crStep.launch?.rolePolicy?.disableAutoMemory);
    assert.isUndefined(by("coord").launch?.rolePolicy?.disableAutoMemory);
    eq(
      (yield* run("cross-run", "h2")).result,
      "RUN_MISMATCH RUN_MISMATCH RUN_MISMATCH MISSING_CHECK".split(" "),
    );
    const n = starts.length;
    const r3 = (yield* run("gate-fail", "h3")).result as {
      skipped: boolean;
      failedChecks: string[];
    };
    eq(
      [r3.skipped, r3.failedChecks, starts.slice(n).some((s) => s.origin.step === "critic")],
      [true, ["cli"], false],
    );
  }).pipe(Effect.scoped, Effect.provide(DB));
});

it.effect("BU-6c: disposable IG E2E proof runs team -> checks -> review -> refuse/reject", () => {
  const j = NodePath.join;
  const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(j(NodeOS.tmpdir(), "bu6c-ig-e2e-")));
  const wf = (p: string, s: string) => (
    NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true }),
    NodeFS.writeFileSync(p, s, "utf8")
  );
  const rd = (p: string) => NodeFS.readFileSync(j(tmp, p), "utf8");
  wf(j(tmp, "drafts/reel-01/caption.md"), "owner-v0");
  const starts: Array<{
    runId: string;
    step: string;
    thread?: string;
    returnedThreadId: string;
  }> = [];
  let cliN = 0;
  const done = (
    reply: string,
    executedFamily: "claude" | "codex",
    executedModel: string,
    output?: Schema.Json,
  ) => ({
    ending: "completed" as const,
    detail: "",
    reply,
    executedModel,
    executedFamily,
    ...(output === undefined ? {} : { output }),
  });
  const agents = WorkflowAgents.of({
    start: (i) =>
      Effect.sync(() => {
        const returnedThreadId = i.thread ?? `th-${starts.length + 1}`;
        starts.push({
          runId: i.origin.runId,
          step: i.origin.step,
          ...(i.thread ? { thread: i.thread } : {}),
          returnedThreadId,
        });
        return { threadId: returnedThreadId, turnId: `turn-${starts.length}` };
      }),
    result: (turn) =>
      Effect.sync(() => {
        const s = starts[Number(turn.turnId.split("-")[1]) - 1]!;
        if (s.step === "coord") return done("r", "claude", "claude-sonnet-5-5", OUTS["t:coord"]);
        if (s.step === "critic") return done("p", "codex", "gpt-6.3-astra", OUTS["t:critic"]);
        const v = s.step === "maker-v3" ? "v3" : s.step === "maker-v2" ? "v2" : "v1";
        wf(j(tmp, `.jeongu/bot-staging/${s.runId}/reel-01/caption.md`), `draft-${v}`);
        return done(v, "claude", "claude-opus-5-5");
      }),
    interrupt: () => Effect.succeed("ended"),
    humanWaitIntervals: () => Effect.succeed([]),
  });
  const proc = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.sync(
        () =>
          ({
            code: ++cliN % 2 === 1 ? 1 : 0,
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
            timedOut: false,
          }) as ProcessRunner.ProcessRunOutput,
      ),
  });
  const critic = {
    project: tmp,
    brief: "Blind review",
    model: {
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "ultra" }],
    },
  };
  const igTeam = Api.workflow(
    "ig-draft-team",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["approve", "reject"]) }),
      returns: Schema.Json,
    },
    ({ mode }, { id: runId }) =>
      Effect.gen(function* () {
        const coord = Api.buildCoordinatorLaunch({ project: tmp, brief: "Route IG draft" });
        assert.strictEqual(coord.enforcementBadge, "host_enforced");
        yield* Api.agent("coord", coord.agentOptions);
        const m1 = yield* Api.agent(
          "maker-v1",
          yield* Api.buildWarmMakerStep({
            project: tmp,
            brief: "Draft v1",
            stagingDir: `.jeongu/bot-staging/${runId}`,
            model: claude,
          }),
        );
        const handle = yield* Api.bindWarmMakerThread(m1.thread);
        const gate = (cn: string, gn: string) =>
          Api.check(cn, { command: "echo", args: [cn], cwd: tmp }).pipe(
            Effect.flatMap((result) =>
              Api.runGatedCritic({
                checks: [{ stepName: cn, result }],
                makerFamily: "claude",
                critic,
                invoke: (l) => Api.agent(gn, l),
              }),
            ),
          );
        assert.isTrue((yield* gate("cli-1", "critic-skip")).skipped);
        yield* Api.agent(
          "maker-v2",
          yield* Api.buildWarmMakerStep({ thread: handle, brief: "Fix lint" }),
        );
        assert.isFalse((yield* gate("cli-2", "critic")).skipped);
        const rev = (summary: string): WorkflowReviewCardData => ({
          version: 1,
          projectRoot: tmp,
          summary,
          producerSteps: ["maker-v1"],
          items: [
            {
              id: "c1",
              path: `.jeongu/bot-staging/${runId}/reel-01/caption.md`,
              targetPath: "drafts/reel-01/caption.md",
              label: "caption.md",
              status: "changed",
            },
          ],
          checks: [
            { label: "CLI lint", status: "pass", stepName: "cli-2", provenance: "cli" },
            {
              label: "Blind critic",
              status: "pass",
              stepName: "critic",
              provenance: "blind_critic",
            },
          ],
        });
        const askRev = (name: string, review: WorkflowReviewCardData, all: boolean) =>
          Api.ask(name, {
            title: review.summary,
            humanOnly: true,
            approvalScope: "creative",
            choices: all
              ? [
                  { value: "approve" },
                  { value: "revise", approves: false },
                  { value: "reject", approves: false },
                ]
              : [{ value: "approve" }],
            data: { review: review as unknown as Schema.Json },
          });
        const r1 = yield* askRev("review-1", rev("Review v2"), true);
        if (Option.isSome(r1) && r1.value.choice === "revise") {
          yield* Api.agent(
            "maker-v3",
            yield* Api.buildWarmMakerStep({ thread: handle, brief: "Polish" }),
          );
          const rev3 = rev("Review v3");
          const r2 = yield* askRev("review-2", rev3, false);
          if (
            Option.isNone(r2) ||
            r2.value.choice !== "approve" ||
            !r2.value.approvedRevisionHash
          ) {
            return yield* Api.stop("missing-approval");
          }
          return (yield* Api.promoteStagedReviewOutputs({
            projectRoot: tmp,
            review: rev3,
            approvedRevisionHash: r2.value.approvedRevisionHash,
          })) as unknown as Schema.Json;
        }
        assert.strictEqual(mode, "reject");
        return yield* Api.archiveRejectedStagingRun({ projectRoot: tmp });
      }).pipe(Effect.orDie),
  );
  const db = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
    Layer.tap((ctx) => runMigrations().pipe(Effect.provide(ctx))),
  );
  const layer = WorkflowEngine.layer([igTeam]).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(WorkflowAgents, agents),
        Layer.succeed(ProcessRunner.ProcessRunner, proc),
        WorkflowStepAuditStore.layer.pipe(Layer.provide(db)),
        NodeCrypto.layer,
        db,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  const waitQ = (w: Workflows.Workflows["Service"], id: string, name: string) =>
    Stream.runHead(
      w.watch.pipe(
        Stream.mapEffect(() => w.get(id)),
        Stream.map((d) =>
          d.run.status === "paused"
            ? { p: d.run.detail }
            : d.questions.find((q) => q.name === name),
        ),
        Stream.filter((q): q is NonNullable<typeof q> => q !== undefined),
      ),
    ).pipe(
      Effect.map((opt) => {
        const g = Option.getOrThrow(opt);
        if ("p" in g) assert.fail(`Paused before ${name}: ${g.p}`);
        return g;
      }),
    );
  return Effect.raceFirst(
    Effect.gen(function* () {
      const w = yield* Workflows.Workflows;
      const who = { label: "jbk", sessionId: "sess-1" };
      const revOf = (q: { request: unknown }) => ({
        revisionHash: (q.request as { revisionHash?: string }).revisionHash!,
      });
      const a = yield* w.start("ig-draft-team", { mode: "approve" }, { idempotencyKey: "ig-1" });
      const q1 = yield* waitQ(w, a.runId, "review-1");
      assert.deepStrictEqual(
        (q1.request as { data: { review: WorkflowReviewCardData } }).data.review.checks?.map(
          (c) => c.provenance,
        ),
        ["cli", "blind_critic"],
      );
      yield* w.answer(a.runId, "review-1", { choice: "revise" }, who, revOf(q1));
      const q2 = yield* waitQ(w, a.runId, "review-2");
      yield* w.answer(a.runId, "review-2", { choice: "approve" }, who, revOf(q2));
      const makers = starts.filter((s) => s.runId === a.runId && s.step.startsWith("maker-"));
      const refused = yield* w.waitFor(a.runId, (r) => r.endedAt !== null || r.status === "paused");
      assert.deepStrictEqual(
        [refused.status, refused.detail],
        [
          "stopped",
          `JeonGu no longer places Bot drafts in your project. This draft is in .jeongu/bot-staging/${a.runId}.`,
        ],
      );
      const firstMakerTid = makers[0]?.returnedThreadId;
      assert.isString(firstMakerTid);
      assert.deepStrictEqual(
        [
          rd("drafts/reel-01/caption.md"),
          rd(`.jeongu/bot-staging/${a.runId}/reel-01/caption.md`),
          NodeFS.existsSync(j(tmp, ".jeongu/bot-backup")),
          makers.map((m) => m.step),
          makers.map((m) => m.thread),
          starts.some((s) => s.step === "critic-skip"),
        ],
        [
          "owner-v0",
          "draft-v3",
          false,
          ["maker-v1", "maker-v2", "maker-v3"],
          [undefined, firstMakerTid, firstMakerTid],
          false,
        ],
      );
      const b = yield* w.start("ig-draft-team", { mode: "reject" }, { idempotencyKey: "ig-2" });
      const qb = yield* waitQ(w, b.runId, "review-1");
      yield* w.answer(b.runId, "review-1", { choice: "reject" }, who, revOf(qb));
      assert.deepStrictEqual(
        [
          (yield* w.waitFor(b.runId, (r) => r.status === "completed")).status,
          rd("drafts/reel-01/caption.md"),
          rd(`.jeongu/bot-backup/${b.runId}-rejected/staged/reel-01/caption.md`),
          NodeFS.existsSync(j(tmp, `.jeongu/bot-staging/${b.runId}`)),
          starts.some((s) => s.step === "critic-skip"),
        ],
        ["completed", "owner-v0", "draft-v2", false, false],
      );
    }),
    Effect.forever(TestClock.adjust("1 second")),
  ).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true }))),
    Effect.provide(layer),
  );
});
