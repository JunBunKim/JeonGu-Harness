// oxlint-disable effecttsgo/node-builtin-import -- dangling-link fixture creation in temp dir.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTeamVerification } from "@t3tools/contracts/workflow";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isStartedByApp } from "../workflows/builtIn.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { WorkflowRolePolicyError, WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";
import * as BotTeamAcceptance from "./BotTeamAcceptance.ts";
import * as WorkflowTeamRoom from "./WorkflowTeamRoom.ts";

const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const botsOn = Layer.orDie(ServerSettings.layerTest({ botsEnabled: true }));
const TEAM = {
  version: 1,
  coordinator: { preset: "default" },
  makers: ["writer", "artist"].map((id) => ({ id, name: id, job: id, writeRoots: ["posts"] })),
  check: { mode: "scoped_copy", command: "node", args: ["run.mjs"], files: ["run.mjs"] },
  reviewer: { enabled: true },
} as const;
const unused = Layer.mergeAll(
  stub(BotTeamAcceptance.BotTeamAcceptance, {}),
  stub(WorkflowRolePolicyStore, {
    get: () =>
      Effect.fail(
        new WorkflowRolePolicyError({
          reason: "RAW_POLICY_SECRET",
          cause: new Error("SQLITE_SECRET"),
        }),
      ),
  }),
  stub(ThreadManagementService.ThreadManagementService, {}),
  stub(ProviderRegistry.ProviderRegistry, {}),
  stub(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("env:local")),
  }),
);

describe("WorkflowTeamRoom", () => {
  it.effect(
    "scopes waits by thread and environment and preserves the tier when workflows are off",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("t:bot");
        const here = EnvironmentId.make("env:local");
        const linked = EnvironmentId.make("env:linked");
        const read = (questions: typeof Workflows.off.questions, environmentId?: EnvironmentId) =>
          WorkflowTeamRoom.WorkflowTeamRoom.use((room) =>
            room.getThreadEnforcement({ threadId, environmentId }),
          ).pipe(
            Effect.provide(WorkflowTeamRoom.layer),
            Effect.provide([
              stub(Workflows.Workflows, { questions }),
              stub(ProjectService.ProjectService, {}),
              stub(WorkflowRolePolicyStore, { get: () => Effect.succeed({ readOnly: true }) }),
              stub(ThreadManagementService.ThreadManagementService, {
                getThreadShell: () => Effect.succeed(null),
              }),
              ProviderRegistry.layerEmpty,
              stub(BotTeamAcceptance.BotTeamAcceptance, {}),
              botsOn,
              stub(ServerEnvironment.ServerEnvironment, { getEnvironmentId: Effect.succeed(here) }),
            ]),
          );
        const question = (environmentId: EnvironmentId | null, id = threadId) => ({
          runId: `${id}:${environmentId}`,
          name: "ask",
          askedAt: "now",
          request: null,
          thread: { threadId: id, environmentId },
        });
        const other = ThreadId.make("t:other");
        const local = [question(null), question(here)];
        const all = Effect.succeed([
          ...local,
          question(linked),
          question(EnvironmentId.make("env:other")),
          question(here, other),
          question(linked, other),
        ]);
        assert.deepStrictEqual((yield* read(all)).openQuestions, local);
        assert.deepStrictEqual((yield* read(all, here)).openQuestions, local);
        assert.deepStrictEqual((yield* read(all, linked)).openQuestions, [question(linked)]);
        assert.deepStrictEqual((yield* read(Effect.succeed([]))).openQuestions, []);

        const off = yield* read(Workflows.off.questions);
        assert.strictEqual(off.tier, "advisory");
        assert.isTrue(off.readOnly);
        assert.isUndefined(off.openQuestions);
        const cause = new Workflows.WorkflowInputError({ problem: "RAW_QUESTION_FAILURE" });
        const error = yield* Effect.flip(read(Effect.fail(cause)));
        assert.strictEqual(error._tag, "RoomDomainError");
        assert.strictEqual(error.problem, "Could not read open workflow questions.");
        assert.strictEqual(error.cause, cause);
      }),
  );

  it.effect("refuses missions and room notes while bots are off", () =>
    Effect.gen(function* () {
      const room = yield* WorkflowTeamRoom.WorkflowTeamRoom;
      const projectId = ProjectId.make("p:off");
      const mission = { projectId, prompt: "draft", idempotencyKey: "k" };
      const started = yield* Effect.flip(room.startRoomRun(mission));
      assert.include(started._tag === "RoomDomainError" ? started.problem : "", "Bots are off");
      const noted = yield* Effect.flip(room.appendRoomNote({ projectId, note: "hi" }));
      assert.include(noted.problem, "Bots are off");
    }).pipe(
      Effect.provide(WorkflowTeamRoom.layer),
      Effect.provide([
        unused,
        ServerSettings.layerTest(),
        stub(Workflows.Workflows, {}),
        stub(ProjectService.ProjectService, {}),
      ]),
    ),
  );

  it.effect(
    "starts missions only for accepted teams, limits and serializes notes, and keeps errors safe",
    () =>
      Effect.gen(function* () {
        const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-room-" });
        const [rA, rB] = [path.join(base, "a", "IG Demo"), path.join(base, "b", "IG Demo")];
        const [pA, pB] = [ProjectId.make("p:a"), ProjectId.make("p:b")];
        const roots: Record<string, string> = { [pA]: rA, [pB]: rB };
        const runs: Array<{
          wf: string;
          key: string;
          ctx: ReadonlyArray<Record<string, unknown>>;
          tags: ReadonlyArray<string>;
          byApp: boolean;
          input: unknown;
        }> = [];
        let team: BotTeamVerification = { status: "none", revision: "r" };
        const layer = Layer.provide(
          WorkflowTeamRoom.layer,
          Layer.mergeAll(
            unused,
            stub(BotTeamAcceptance.BotTeamAcceptance, { verify: () => Effect.sync(() => team) }),
            botsOn,
            stub(Workflows.Workflows, {
              ...Workflows.disabled,
              start: (wf, input, o) => {
                const ctx =
                  (input as { roomContext?: ReadonlyArray<Record<string, unknown>> })
                    ?.roomContext ?? [];
                const byApp = isStartedByApp(o);
                runs.push({
                  wf,
                  key: o.idempotencyKey,
                  ctx,
                  tags: o.reservedTags ?? [],
                  byApp,
                  input,
                });
                return Effect.succeed({ runId: `run:${o.idempotencyKey}` });
              },
            }),
            stub(ProjectService.ProjectService, {
              getById: (id) =>
                Effect.succeed(
                  roots[id]
                    ? Option.some({ id, workspaceRoot: roots[id] } as never)
                    : Option.none(),
                ),
            }),
          ),
        );
        for (const r of [rA, rB])
          yield* fs.makeDirectory(path.join(r, "team"), { recursive: true });

        yield* Effect.gen(function* () {
          const room = yield* WorkflowTeamRoom.WorkflowTeamRoom;
          const go = (projectId: ProjectId, idempotencyKey: string) =>
            room.startRoomRun({ projectId, prompt: "draft", idempotencyKey });
          const failErr = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);
          const fail = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
            Effect.map(Effect.flip(effect), (e) =>
              "problem" in e ? String(e.problem) : e.message,
            );
          const setPaused = (r: string, id: string, paused: boolean) =>
            fs
              .makeDirectory(path.join(r, "team", id), { recursive: true })
              .pipe(
                Effect.andThen(
                  fs.writeFileString(
                    path.join(r, "team", id, "profile.json"),
                    JSON.stringify({ id, paused }),
                  ),
                ),
              );
          assert.strictEqual(
            yield* fail(go(ProjectId.make(`p:${"z".repeat(10_003)}`), "k-huge")),
            "Project was not found.",
          );

          assert.include(yield* fail(go(pA, "k0")), "no accepted bot team");
          team = { status: "changed", reasons: ['Check file "run.mjs" changed.'], revision: "r" };
          assert.include(yield* fail(go(pA, "k1")), 'Check file "run.mjs" changed.');
          const checkFiles = [{ path: "run.mjs", sha256: "abc" }];
          team = { status: "accepted", settings: TEAM, checkFiles, revision: "r" };
          for (const id of ["writer", "artist"]) yield* setPaused(rA, id, true);
          assert.include(yield* fail(go(pA, "k2")), "Every maker is paused");
          assert.deepStrictEqual(runs, []);
          // Enforce 128-char botId cap before touching disk.
          assert.include(
            yield* fail(room.appendRoomNote({ projectId: pA, botId: "b".repeat(129), note: "hi" })),
            "128",
          );

          // Concurrent appends + <=2,000-char note hitting exact 8,191-byte serialized boundary survive >16KB tail read.
          const logA = path.join(rA, ".jeongu", "room-log.ndjson");
          yield* fs.makeDirectory(path.join(rA, ".jeongu"), { recursive: true });
          yield* fs.writeFileString(logA, `${"한".repeat(6000)}\n{"partial":`);
          yield* Effect.forEach(
            [0, 1, 2, 3],
            (i) =>
              room.appendRoomNote({ projectId: pA, botId: "b".repeat(128), note: `n-${i}\nl2` }),
            { concurrency: "unbounded" },
          );
          const seed = `${"한".repeat(1200)}${"\u0001".repeat(750)}`;
          const probe = `${JSON.stringify({ at: "1970-01-01T00:00:00.000Z", botId: "m", note: seed })}\n`;
          const pad = 8_191 - Buffer.byteLength(probe, "utf8");
          const maxNote = `${seed}${"a".repeat(pad)}`;
          assert.isAtMost(maxNote.length, 2_000);
          yield* room.appendRoomNote({ projectId: pA, botId: "m", note: maxNote });
          const sizeAfterMax = (yield* fs.stat(logA)).size;
          const overNote = `${maxNote}a`;
          assert.isAtMost(overNote.length, 2_000);
          assert.include(
            yield* fail(room.appendRoomNote({ projectId: pA, botId: "m", note: overNote })),
            "8191 UTF-8 bytes",
          );
          assert.strictEqual((yield* fs.stat(logA)).size, sizeAfterMax);

          // Same-basename projects get isolated keys, reserved tags, and exact delivered roomContext.
          for (const r of [rA, rB]) yield* setPaused(r, "writer", false);
          assert.notEqual((yield* go(pA, "same")).runId, (yield* go(pB, "same")).runId);
          const cA = normalizeProjectPathForComparison(rA);
          assert.deepStrictEqual([runs[0]?.wf, runs[0]?.byApp], ["jeongu-bot-mission", true]);
          const real = yield* fs.realPath(rA);
          assert.deepInclude(runs[0]?.input, {
            environmentId: "env:local",
            projectId: pA,
            canonicalProjectRoot: normalizeProjectPathForComparison(real),
            settings: TEAM,
            checkFiles,
          });
          assert.notEqual(runs[0]?.key, runs[1]?.key);
          assert.deepStrictEqual(runs[0]?.tags, [`project:${cA}`, `room:${cA}`]);
          assert.strictEqual(runs[0]?.ctx.length, 5);
          assert.strictEqual(runs[0]?.ctx[4]?.["note"], maxNote);

          // Dangling link returns bounded fallback RPC error without leaking host paths or creating outside files.
          const dirB = path.join(rB, ".jeongu");
          yield* fs.makeDirectory(dirB, { recursive: true });
          const outside = path.join(base, "outside-missing");
          yield* Effect.promise(() =>
            NodeFS.promises.symlink(outside, path.join(dirB, "room-log.ndjson"), "junction"),
          );
          const readErr = yield* failErr(go(pB, "k3"));
          const writeErr = yield* failErr(room.appendRoomNote({ projectId: pB, note: "x" }));
          assert.strictEqual(readErr._tag, "RoomDomainError");
          if (readErr._tag === "RoomDomainError") {
            assert.strictEqual(readErr.problem, "Could not read room log.");
            assert.isDefined(readErr.cause);
          }
          assert.strictEqual(writeErr.problem, "Could not append to .jeongu/room-log.ndjson.");
          assert.isDefined(writeErr.cause);
          assert.isFalse(yield* fs.exists(outside));
          assert.strictEqual(runs.length, 2);

          // getThreadEnforcement maps store failures to safe RoomDomainError with preserved cause.
          const enfErr = yield* failErr(
            room.getThreadEnforcement({ threadId: ThreadId.make(`t:${"x".repeat(120)}`) }),
          );
          assert.strictEqual(enfErr._tag, "RoomDomainError");
          assert.strictEqual(enfErr.problem, "Could not read thread role policy.");
          assert.notInclude(enfErr.problem, "RAW_POLICY_SECRET");
          assert.notInclude(enfErr.problem, "SQLITE_SECRET");
          assert.instanceOf(enfErr.cause, WorkflowRolePolicyError);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
