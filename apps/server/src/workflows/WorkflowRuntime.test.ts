import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { type BuiltInWorkflow, builtInWorkflows, startBuiltIn } from "./builtIn.ts";
import { every, webhook } from "./triggers.ts";
import { wait, workflow } from "./workflow.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { it } from "../testUtils/overlappingIt.ts";

/** Waits to be let go. */
const hold = `T3.workflow("hold", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const greet = (says: string) => `const { workflow } = T3;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(${JSON.stringify(says)}),
);
`;

const makeInMemoryAgents = () => {
  const turns = new Map<string, Deferred.Deferred<AgentResult>>();
  const turn = (key: string) => {
    const existing = turns.get(key);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<AgentResult>();
    turns.set(key, created);
    return created;
  };
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turn(input.key);
        return {
          threadId: input.thread ?? `thread-${input.key}`,
          turnId: input.key,
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        };
      }),
    result: (started) => Deferred.await(turn(started.turnId)),
    interrupt: (thread) =>
      Effect.suspend(() => {
        const key = thread.turnId;
        const pending = key === undefined ? undefined : turns.get(key);
        if (pending === undefined) return Effect.succeed("ended" as const);
        return Deferred.succeed(pending, {
          ending: "stopped",
          detail: "interrupted",
          reply: "",
        }).pipe(Effect.map((stopped) => (stopped ? ("stopped" as const) : ("ended" as const))));
      }),
    humanWaitIntervals: () => Effect.succeed([]),
  });
};

const waitForProblem = (
  workflows: Workflows.Workflows["Service"],
  matches: boolean | ((problem: string | null | undefined) => boolean),
) =>
  Workflows.wholeLists(workflows.watch).pipe(
    Stream.filter((snapshot) =>
      typeof matches === "boolean"
        ? (snapshot.definition?.problem != null) === matches
        : matches(snapshot.definition?.problem),
    ),
    Stream.runHead,
  );

// Like the real watch it says when it is watching, which is what rescans the folder after a watch is
// opened again. Windows does that for a burst of writes beside it, and loses what the old one held.
const toldBy =
  (changed: Queue.Queue<FileSystem.WatchEvent>): FileSystem.FileSystem["watch"] =>
  (_path, options) =>
    Stream.fromQueue(changed).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.())));

const makeFolder = Effect.fn("makeFolder")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-defs-" });
  const directory = path.join(home, "workflows");
  const at = (name: string) => path.join(directory, name);
  yield* fileSystem.makeDirectory(directory);
  return { fileSystem, path, home, directory, at };
});

/** A folder holding `hold.ts`, and the workflow runtime over it on a fresh database. */
const setup = Effect.fn("setup")(function* (
  options: {
    readonly wrap?: (fileSystem: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly agents?: WorkflowAgents["Service"];
    readonly store?: typeof WorkflowStore.layer;
    readonly builtIns?: ReadonlyArray<BuiltInWorkflow>;
  } = {},
) {
  const { fileSystem, path, home, directory, at } = yield* makeFolder();
  yield* fileSystem.writeFileString(at("hold.ts"), hold);
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );
  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions, options.store).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, options.agents ?? makeInMemoryAgents())),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
        // Replacing an engine takes time. One started at the instant the last one stopped mints
        // message ids that one already stored, and a run started then never gets under way.
        Layer.provide(Layer.effectDiscard(TestClock.adjust("1 second"))),
      ),
    ),
    directory,
    Effect.succeed(true),
    options.builtIns,
  ).pipe(
    Effect.provideService(ProjectStore.ProjectStoreV2, {
      // The real rows hold bits, which the engine's setting for reading integers would break.
      list: () =>
        Effect.flatMap(SqlClient.SafeIntegers, (leaked) =>
          leaked
            ? Effect.fail(
                new ProjectStore.ProjectStoreV2Error({ operation: "list", cause: leaked }),
              )
            : Effect.succeed([{ workspaceRoot: "/work/site" }]),
        ),
    } as never),
    Effect.provide(Layer.orDie(database)),
    Effect.provideService(
      FileSystem.FileSystem,
      options.wrap ? options.wrap(fileSystem) : fileSystem,
    ),
  );
  return { fileSystem, at, directory, made, runtime: Layer.effectContext(made) };
});

it.effect(
  "every file in the folder defines workflows, and a saved file is verified before it runs",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, runtime } = yield* setup({
        wrap: (fileSystem) => ({
          ...fileSystem,
          watch: toldBy(changed),
        }),
      });
      const writeOutside = (name: string, contents: string) =>
        fileSystem
          .writeFileString(at(name), contents)
          .pipe(Effect.andThen(Queue.offer(changed, { _tag: "Update", path: at(name) })));

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        // A file that does not parse is not written, and says where it breaks.
        const broken = yield* definitions.save("greet.ts", "T3.workflow(\n  'x',\n];\n");
        assert.isFalse(broken.changed);
        assert.deepStrictEqual(
          broken.problems.map((problem) => [problem.file, problem.line]),
          [["greet.ts", 3]],
        );
        // Nor is one that defines what another file already does, or drops what a run needs.
        const twice = yield* definitions.save("again.ts", hold);
        assert.include(
          twice.problems[0]?.message ?? "",
          "hold@1 is defined twice, in again.ts and hold.ts",
        );
        const dropped = yield* definitions.save("hold.ts", greet("hello"));
        assert.include(
          dropped.problems[0]?.message ?? "",
          "hold@1 is no longer defined, and 1 of its runs",
        );
        // Nor one that exports something shaped like a workflow without what the engine walks.
        const shaped = yield* definitions.save(
          "shaped.ts",
          'export default [{ name: "shaped", version: 1, body: () => Effect.void }];\n',
        );
        assert.include(shaped.problems[0]?.message ?? "", "is not a workflow");
        // Nor one with an option nothing reads, or a time a schedule cannot fire at.
        const misspelt = yield* definitions.save(
          "misspelt.ts",
          'T3.workflow("misspelt", { version: 1, payload: Schema.Struct({}), retries: 2 }, () => Effect.void);\n',
        );
        assert.include(misspelt.problems[0]?.message ?? "", "does not take `retries`");
        const late = yield* definitions.save(
          "late.ts",
          'T3.workflow("late", { version: 1, payload: T3.Tick, triggers: [T3.daily("9am")] }, () => Effect.void);\n',
        );
        assert.include(late.problems[0]?.message ?? "", "24-hour time");
        const weekday = yield* definitions.save(
          "weekday.ts",
          'T3.workflow("weekday", { version: 1, payload: T3.Tick, triggers: [T3.daily("09:00", 1)] }, () => Effect.void);\n',
        );
        assert.include(weekday.problems[0]?.message ?? "", "options must be an object");
        const banana = yield* definitions.save(
          "banana.ts",
          'T3.workflow("banana", { version: 1, payload: T3.Tick, triggers: [T3.every("banana")] }, () => Effect.void);\n',
        );
        assert.include(banana.problems[0]?.message ?? "", 'Write one such as "5 minutes"');
        const twoHooks = yield* definitions.save(
          "hooks.ts",
          'T3.workflow("hooks", { version: 1, payload: T3.WebhookRequest, triggers: [T3.webhook("in"), T3.webhook("in")] }, () => Effect.void);\n',
        );
        assert.include(twoHooks.problems[0]?.message ?? "", 'two hooks named "in"');
        assert.include((yield* definitions.remove("hold.ts")).problems[0]?.message ?? "", "hold@1");
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.name),
          ["hold.ts"],
        );
        // The same change made outside the app is refused as a whole: the file still reads as the
        // version that runs, until it is put back.
        yield* writeOutside("hold.ts", greet("hello"));
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        // Only that file is held back: another file's change still runs, and the held one says why.
        const other =
          'T3.workflow("other", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n';
        // A file the folder's naming leaves out says so, instead of never running without a word.
        yield* fileSystem.writeFileString(at("my flow.ts"), other);
        assert.deepStrictEqual(yield* definitions.save("other.ts", other), {
          changed: true,
          problems: [],
        });
        yield* workflows.start("other", {}, { idempotencyKey: "o" });
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => [file.name, file.problems.length]),
          [
            ["hold.ts", 1],
            ["other.ts", 0],
          ],
        );
        assert.deepStrictEqual(
          (yield* definitions.read).problems.map((problem) => problem.file),
          ["my flow.ts"],
        );
        yield* fileSystem.remove(at("my flow.ts"));
        assert.deepStrictEqual(yield* definitions.remove("other.ts"), {
          changed: true,
          problems: [],
        });
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);
        // A change outside the app that defines a version twice in one file is held back too.
        yield* writeOutside("hold.ts", hold + hold);
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);

        // A new file that passes is there from now on, and what it defines can be started.
        const saved = { changed: true, problems: [] };
        assert.deepStrictEqual(yield* definitions.save("greet.ts", greet("hello")), saved);
        assert.equal(yield* fileSystem.readFileString(at("greet.ts")), greet("hello"));
        const greeted = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
        const done = yield* workflows.waitFor(greeted.runId, (run) => run.status === "completed");
        assert.equal(done.result, "hello");
        // The run that was waiting came through the reload and can still be let go.
        yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");

        // Someone breaks a file outside the app: its last good version keeps running, and the
        // other files go on changing.
        yield* writeOutside("greet.ts", "T3.workflow(");
        yield* waitForProblem(workflows, true);
        const read = yield* definitions.read;
        assert.deepStrictEqual(
          read.files.map((file) => [file.name, file.problems.length]),
          [
            ["greet.ts", 1],
            ["hold.ts", 0],
          ],
        );
        const still = yield* workflows.start("greet", {}, { idempotencyKey: "g2" });
        assert.equal(
          (yield* workflows.waitFor(still.runId, (run) => run.status === "completed")).result,
          "hello",
        );
        // And fixes it, saying something else, this time as the file's one default export.
        yield* writeOutside(
          "greet.ts",
          greet("hi").replace("\nworkflow(", "\nexport default workflow("),
        );
        yield* waitForProblem(workflows, false);
        const fixed = yield* workflows.start("greet", {}, { idempotencyKey: "g3" });
        assert.equal(
          (yield* workflows.waitFor(fixed.runId, (run) => run.status === "completed")).result,
          "hi",
        );
        // A file taken away takes its workflows with it.
        assert.deepStrictEqual(yield* definitions.remove("greet.ts"), saved);
        const gone = yield* workflows
          .start("greet", {}, { idempotencyKey: "g4" })
          .pipe(Effect.flip);
        assert.equal(gone._tag, "WorkflowNotRegisteredError");
        // With no file left, nothing runs, and the runs that ended can still be read.
        assert.deepStrictEqual(yield* definitions.remove("hold.ts"), saved);
        assert.equal((yield* workflows.get(held.runId)).run.status, "completed");
        assert.includeMembers(
          (yield* workflows.list()).map((run) => run.runId),
          [held.runId, greeted.runId],
        );
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Vitest's module runner loads a file its own way; only Node keeps a CommonJS file by its path.
it.live("a file without imports or exports loads again after it changes", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("greet.ts"), greet("hi"));
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace('"hi"', '"hello"'));
        const second = yield* loadDefinitions(file, 2);
        return [first.length, second.length];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "--eval", twice, at("greet.ts")],
        { cwd: import.meta.dirname },
      ),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[1,1]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A helper whose name ends in the file's name is named first in the stack, but is not the file.
it.effect("a load error points at the file's line, not a helper whose name ends the same", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("_greet.ts"),
      'export const fail = () => {\n  throw new Error("no");\n};\n',
    );
    yield* fileSystem.writeFileString(
      at("greet.ts"),
      'import { fail } from "./_greet.ts";\n\nfail();\n',
    );
    const { files } = yield* Effect.flatMap(
      WorkflowRuntime.WorkflowDefinitions,
      (definitions) => definitions.read,
    ).pipe(Effect.provide(runtime), Effect.scoped);
    assert.deepStrictEqual(
      files
        .find((file) => file.name === "greet.ts")
        ?.problems.map((problem) => [problem.file, problem.line]),
      [["greet.ts", 3]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a definition without a payload is reported and keeps the other files' workflows", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("nopayload.ts"),
      'T3.workflow("nopayload", { version: 1 }, () => Effect.succeed("hi"));\n',
    );
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const started = yield* workflows
        .start("hold", {}, { idempotencyKey: "h" })
        .pipe(Effect.mapError(String), Effect.exit);
      assert.isTrue(Exit.isSuccess(started), String(started));
      const { files } = yield* Effect.flatMap(
        WorkflowRuntime.WorkflowDefinitions,
        (definitions) => definitions.read,
      );
      assert.include(
        files
          .find((file) => file.name === "nopayload.ts")
          ?.problems.map((problem) => problem.message)
          .join("\n") ?? "",
        "payload",
      );
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Node keeps an imported module by its address, so a helper the file imports must load again too.
it.live("a file loads again with the current version of the helpers it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("_helpers.ts"), 'export const x = "old";\n');
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { x } from "./_helpers.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(x));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "_helpers.ts");
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(helpers, 'export const x = "new";\\nexport const y = "added";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("{ x }", "{ x, y }").replace("version: 1", "version: 2"));
        const second = yield* loadDefinitions(file, 2).pipe(
          Effect.map((loaded) => loaded.map((definition) => definition.version)),
          Effect.catchCause((cause) => Effect.succeed(String(cause))),
        );
        return [first.map((definition) => definition.version), second];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[[1],[2]]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a change held back by a run goes in once that run ends, with no further edit", () =>
  Effect.gen(function* () {
    // The folder's changes are told by hand, so the test does not hang on a watcher starting.
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: toldBy(changed),
      }),
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      yield* fileSystem.writeFileString(at("hold.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      yield* waitForProblem(workflows, true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
      // Nothing is told of the folder now: the held change goes in on its own.
      yield* waitForProblem(workflows, false);
      assert.deepStrictEqual(
        (yield* definitions.read).files.map((file) => file.workflows),
        [["greet@1"]],
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A rescan loads a file again only when it or a helper it imports changed, so a load that fails
// on a missing helper must count that helper as imported for its creation to be seen.
it.live("a load that cannot find a helper counts it among the files it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { value } from "./helpers/value.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(value));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "helpers");
      const named = (path) => NodePath.relative(NodePath.dirname(file), path).replaceAll(NodePath.sep, "/");
      const program = Effect.gen(function* () {
        const missing = new Set();
        const failed = yield* loadDefinitions(file, 1, missing).pipe(Effect.flip);
        NodeFS.mkdirSync(helpers);
        NodeFS.writeFileSync(NodePath.join(helpers, "value.ts"), 'export const value = "ready";\\n');
        const found = new Set();
        const loaded = yield* loadDefinitions(file, 2, found);
        return [
          failed._tag,
          [...missing].map(named),
          [...found].map(named),
          loaded.length,
        ];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(
      stdout.trim(),
      JSON.stringify([
        "WorkflowDefinitionsLoadError",
        ["helpers/value.ts"],
        ["helpers/value.ts"],
        1,
      ]),
      stderr,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("with no engine up, a change still keeps a version a waiting run needs", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let failing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.suspend(() =>
        failing ? Effect.die(new Error("database temporarily unavailable")) : WorkflowStore.make,
      ),
    );
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: toldBy(changed) }),
      store,
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      // The replacement and the restore both fail, so no engine is left to ask about runs.
      failing = true;
      yield* fileSystem.writeFileString(at("greet.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("greet.ts") });
      yield* waitForProblem(workflows, (text) => text?.includes("engine did not start") === true);
      yield* fileSystem.writeFileString(at("hold.ts"), greet("bye").replace('"greet"', '"bye"'));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      failing = false;
      yield* waitForProblem(
        workflows,
        (text) => text?.includes("hold@1 is no longer defined") === true,
      );
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      assert.equal(
        (yield* workflows.waitFor(held.runId, (run) => run.status === "completed")).result,
        "go on",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a reload does not wait for an agent that is still at work, and its step ends with the turn",
  () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<AgentResult>();
      const started = yield* Deferred.make<void>();
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            Effect.as(Deferred.succeed(started, undefined), {
              threadId: "thread",
              turnId: input.key,
            }),
          result: () => Deferred.await(ended),
          interrupt: () => Effect.succeed("stopped" as const),
          humanWaitIntervals: () => Effect.succeed([]),
        },
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.agent("work", { brief: "Do it.", project: "p" }), (done) => done.value),
);
`,
      );
      const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const helped = yield* ticking(
          Effect.gen(function* () {
            const run = yield* workflows.start("helper", {}, { idempotencyKey: "a" });
            yield* Deferred.await(started);
            yield* workflows.waitFor(run.runId, (row) => row.status === "waiting");
            return run;
          }),
        );

        // The test clock stands still during the save, so an engine that waited for the agent's
        // step to finish would never stop: the step is not given up on, and the turn does not end.
        // The swap cannot be interrupted, so a stuck save is unblocked by ending the turn.
        const saving = yield* Effect.forkChild(definitions.save("greet.ts", greet("hello")));
        const saved = yield* Fiber.await(saving).pipe(
          Effect.timeoutOption("10 seconds"),
          TestClock.withLive,
        );
        if (Option.isNone(saved)) {
          yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "late" });
          yield* ticking(Fiber.await(saving));
          assert.fail("The reload waited for the agent's turn to end.");
        }
        assert.isTrue(Exit.isSuccess(saved.value) && saved.value.value.changed);
        assert.equal((yield* workflows.get(helped.runId)).run.status, "waiting");

        // The turn ends after the reload, and the new engine carries its result into the run.
        yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "all done" });
        const done = yield* ticking(
          workflows.waitFor(helped.runId, (run) => run.status === "completed"),
        );
        assert.equal(done.result, "all done");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancellation stops linked launches and corrections acknowledged late", () =>
  Effect.gen(function* () {
    for (const late of ["work/0", "work/0/correct/0"]) {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const stops: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepThread: (...args) =>
              real
                .stepThread(...args)
                .pipe(
                  Effect.tap(() =>
                    args[4].endsWith(`/${late}`)
                      ? Deferred.succeed(recorded, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            (input.key.endsWith(`/${late}`)
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.void
            ).pipe(Effect.as({ threadId: "thread", environment: "env-b", turnId: input.key })),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "" }),
          interrupt: (turn) =>
            Effect.sync(() => {
              if (!turn.turnId?.endsWith(`/${late}`)) return "ended" as const;
              stops.push(turn);
              return "stopped" as const;
            }),
          humanWaitIntervals: () => Effect.succeed([]),
        },
        store,
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.asVoid(T3.agent("work", { brief: "Do it.", project: "p", environment: "env-b", returns: Schema.Struct({ head: Schema.String }) })),
);
`,
      );
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("helper", {}, { idempotencyKey: late });
        yield* Deferred.await(started);
        yield* workflows.cancel(runId);
        yield* Deferred.succeed(reply, undefined);
        yield* Deferred.await(recorded);
        yield* workflows.sweep;
        assert.deepStrictEqual(stops, [
          { threadId: "thread", environment: "env-b", turnId: `${runId}/${late}` },
        ]);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "workflows are off until turned on, and a run left waiting when they are turned off goes on once they are on again",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, directory, made } = yield* setup();
      // Its top level counts the times it was loaded.
      yield* fileSystem.writeFileString(
        at("counted.ts"),
        "globalThis.t3GatedLoads = (globalThis.t3GatedLoads ?? 0) + 1;\nexport default [];\n",
      );
      const loads = () => (globalThis as { t3GatedLoads?: number }).t3GatedLoads ?? 0;
      yield* Effect.gen(function* () {
        const { turn, context } = yield* WorkflowRuntime.gate(made, directory);
        const workflows = Context.get(context, Workflows.Workflows);
        const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
        const start = workflows.start("hold", {}, { idempotencyKey: "h" });

        assert.equal((yield* Effect.flip(start)).message, Workflows.OFF);
        assert.equal((yield* Effect.flip(workflows.list())).message, Workflows.OFF);
        assert.deepStrictEqual((yield* definitions.read).files, []);
        assert.equal(loads(), 0);

        yield* turn(true);
        assert.equal(loads(), 1);
        const held = yield* start;
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        yield* turn(false);
        const signal = workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        assert.equal((yield* Effect.flip(signal)).message, Workflows.OFF);

        yield* turn(true);
        yield* signal;
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");
      }).pipe(Effect.scoped, Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const Live = Workflows.Workflows;
/** A built-in workflow that waits to be let go, then says its version. */
const makeShipped = () => {
  const onEnd = () => Effect.suspend(() => shipped.cleanup);
  const definition = (version: number) => ({
    ...workflow("shipped", { version, payload: Schema.Struct({}), onEnd }, () =>
      wait("go", { returns: Schema.String }).pipe(
        Effect.map((said) => `${Option.getOrNull(said)} on ${version}`),
      ),
    ),
    triggers: [every("1 minute"), webhook("in")],
  });
  const shipped = {
    name: "shipped",
    cleansUp: [1, 2],
    cleanup: Effect.void as Effect.Effect<unknown>,
    versions: [1],
    loads: 0,
    load: async () => (shipped.loads++, shipped.versions.map(definition)),
  };
  return shipped;
};
const defines = (name: string, version: number) =>
  `T3.workflow(${JSON.stringify(name)}, { version: ${version}, payload: Schema.Struct({}) }, () => Effect.void);\n`;
/** Two that look like bot teams, one of them a project's, and two that start the one they are told. */
const teams = `${defines("site-team", 1)}${defines("other-team", 1)}
const told = { version: 1, payload: Schema.Struct({ name: Schema.String }) };
T3.workflow("starts", told, ({ name }) =>
  T3.step("start", { returns: Schema.Json, retry: { times: 0 } }, T3.start({ name, version: 1 }, {}, { key: "s" })));
T3.workflow("invokes", told, ({ name }) => T3.invoke("call", { name, version: 1 }, {}));
`;
const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.adjust("1 second").pipe(
    Effect.andThen(Effect.scoped(effect)),
    Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
  );
const until = (runId: string, status: string) =>
  Live.use((live) => live.waitFor(runId, (run) => run.status === status));
const waiting = <E, R>(started: Effect.Effect<{ readonly runId: string }, E, R>) =>
  Effect.tap(started, ({ runId }) => until(runId, "waiting"));
const letGo = (runId: string) =>
  Live.use((live) => live.signal({ runId, wait: "go" }, "let go", { id: runId }));

it.effect("only the app starts a built-in, no file replaces it, and no old bot team starts", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const shipped = makeShipped();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: toldBy(changed) }),
      builtIns: [shipped, ...builtInWorkflows],
    });
    yield* fileSystem.writeFileString(at("early.ts"), defines("shipped", 9));
    yield* fileSystem.writeFileString(at("broken.ts"), "T3.workflow(");
    yield* fileSystem.writeFileString(at("teams.ts"), teams);
    const built = "shipped is built into JeonGu";
    const only = `${built}, and only JeonGu itself starts it.`;
    const team = "site-team is an old bot team script, and JeonGu no longer starts those.";
    yield* Effect.gen(function* () {
      const workflows = yield* Live;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const problems = Effect.map(definitions.read, ({ files }) =>
        files.flatMap(({ name, problems, workflows }) =>
          problems.map(({ message }) => `${name} ${workflows.length} ${message.includes(built)}`),
        ),
      );
      const refuses = Effect.fnUntraced(function* (name: string, why: string, key = name) {
        const start = workflows.start(name, {}, { idempotencyKey: "k" });
        assert.equal((yield* Effect.flip(start)).message, why);
        for (const caller of ["starts", "invokes"]) {
          const { runId } = yield* workflows.start(caller, { name }, { idempotencyKey: key });
          assert.include((yield* until(runId, "paused")).detail ?? "", why);
        }
      });
      const taken = ["broken.ts 0 false", "early.ts 0 true"];
      assert.deepStrictEqual(yield* problems, taken);
      yield* refuses("shipped", only);
      assert.equal(shipped.loads, 0);
      yield* refuses("jeongu-bot-mission", only.replaceAll("shipped", "jeongu-bot-mission"));
      yield* refuses("site-team", team);
      const other = yield* workflows.start("other-team", {}, { idempotencyKey: "k" });
      yield* until(other.runId, "completed");
      const { runId } = yield* waiting(
        startBuiltIn(workflows, shipped, {}, { idempotencyKey: "k" }),
      );
      assert.equal(shipped.loads, 1);
      yield* refuses("shipped", only, "once it runs");
      const [, , , hookId = "", token = ""] = (yield* workflows.hooks)[0]?.path.split("/") ?? [];
      const request = { method: "POST", headers: {}, query: "", body: "" };
      const posted = workflows.deliver({ hookId, token, request });
      assert.equal((yield* Effect.flip(posted)).message, only);
      const saved = yield* definitions.save("late.ts", defines("shipped", 2));
      assert.include(saved.problems[0]?.message ?? "", built);
      yield* fileSystem.writeFileString(at("late.ts"), defines("shipped", 1));
      yield* Queue.offer(changed, { _tag: "Create", path: at("late.ts") });
      yield* waitForProblem(workflows, (text) => text?.includes("late.ts") === true);
      assert.deepStrictEqual(yield* problems, [...taken, "late.ts 0 true"]);
      // The schedule was due many times over by now, and none of it started a run.
      yield* TestClock.adjust("5 minutes");
      yield* workflows.sweep;
      yield* letGo(runId);
      assert.equal((yield* until(runId, "completed")).result, "let go on 1");
      const runs = (yield* workflows.list()).filter((row) => row.workflow === "shipped");
      assert.deepEqual([runs.length, runs[0]?.runId], [1, runId]);
    }).pipe(Effect.provide(runtime), ticking);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a built-in's runs wait for their own version, finish, and are never a file's", () =>
  Effect.gen(function* () {
    const shipped = makeShipped();
    const builtIns: Array<BuiltInWorkflow> = [];
    const { fileSystem, at, runtime } = yield* setup({ builtIns });
    /** Runs it on the server started anew, with these versions in it. */
    const on = (versions: Array<number>) => {
      Object.assign(shipped, { versions, loads: 0 });
      return <A, E, R>(use: Effect.Effect<A, E, R>) => use.pipe(Effect.provide(runtime), ticking);
    };
    const start = (key: string) =>
      Live.use((live) => startBuiltIn(live, shipped, {}, { idempotencyKey: key })).pipe(waiting);
    const get = (runId: string) => Live.use((live) => live.get(runId));
    // A file had the name before the app did, and left a run of the same version.
    yield* fileSystem.writeFileString(at("shipped.ts"), hold.replace("hold", "shipped"));
    const file = yield* Live.use((live) =>
      live.start("shipped", {}, { idempotencyKey: "file" }),
    ).pipe(waiting, on([]));
    builtIns.push(shipped);
    const old = yield* Effect.gen(function* () {
      assert.equal(shipped.loads, 0);
      const run = yield* start("old");
      assert.include((yield* Effect.flip(start("file"))).message, "a workflow file named shipped");
      yield* letGo(file.runId);
      return run;
    }).pipe(on([1]));
    yield* Effect.gen(function* () {
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const { run } = yield* get(old.runId);
      const why = "version 1 of shipped, which this JeonGu does not have";
      assert.deepStrictEqual([run.status, run.detail, run.retired], ["waiting", why, true]);
      // Other files change and other runs go on as if it were not there.
      const taken = { changed: true, problems: [] };
      assert.deepStrictEqual(yield* definitions.save("other.ts", defines("other", 1)), taken);
      assert.deepStrictEqual(yield* definitions.remove("other.ts"), taken);
      const fresh = yield* start("fresh");
      yield* letGo(fresh.runId);
      assert.equal((yield* until(fresh.runId, "completed")).result, "let go on 2");
      // Let go while its version is missing, for longer than the engine gives one to turn up.
      assert.equal(yield* letGo(old.runId), "delivered");
      yield* TestClock.adjust("10 minutes");
      assert.equal((yield* get(old.runId)).run.status, "waiting");
    }).pipe(on([2]));
    const gone = yield* Effect.gen(function* () {
      assert.equal((yield* until(old.runId, "completed")).result, "let go on 1");
      // The file's run was let go too, and there is a version 1, but not its own.
      const { run } = yield* get(file.runId);
      assert.deepStrictEqual([run.status, run.retired], ["waiting", true]);
      const cancelled = yield* start("gone");
      shipped.cleanup = Effect.never;
      yield* Live.use((live) => live.cancel(cancelled.runId));
      return cancelled;
    }).pipe(on([1, 2]));
    // Its cleanup was cut off. That alone loads the built-in, beside a file that only looks like a
    // workflow and stops the engine. Once the cleanup is done, nothing does.
    const odd = `{ name: "odd", version: 1, body() {}, triggers: [], resumeAfter: [], asks: {} }`;
    yield* fileSystem.writeFileString(at("odd.ts"), `export default ${odd};\n`);
    shipped.cleanup = Effect.void;
    yield* Live.use((live) =>
      Stream.filter(live.watch, ({ runs }) =>
        runs.some((run) => run.runId === gone.runId && run.progress?.step?.status === "completed"),
      ).pipe(Stream.runHead),
    ).pipe(on([1, 2]));
    assert.equal(shipped.loads, 1);
    yield* Live.pipe(on([1, 2]));
    assert.equal(shipped.loads, 0);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run of a built-in this server does not have holds back no file", () =>
  Effect.gen(function* () {
    const shipped = makeShipped();
    const builtIns: Array<BuiltInWorkflow> = [shipped];
    const { runtime } = yield* setup({ builtIns });
    const { runId } = yield* Live.use((live) =>
      startBuiltIn(live, shipped, {}, { idempotencyKey: "k" }),
    ).pipe(waiting, Effect.provide(runtime), ticking);
    // An app without it, such as an older one, is started on the same database.
    builtIns.pop();
    yield* Effect.gen(function* () {
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const taken = { changed: true, problems: [] };
      assert.deepStrictEqual(yield* definitions.save("other.ts", defines("other", 1)), taken);
      assert.deepStrictEqual(yield* definitions.remove("other.ts"), taken);
      assert.isNull((yield* definitions.read).problem);
      // Nor is it handed to a file that takes its name here and starts one under its key.
      assert.deepStrictEqual(yield* definitions.save("shipped.ts", defines("shipped", 1)), taken);
      const start = Live.use((live) => live.start("shipped", {}, { idempotencyKey: "k" }));
      assert.include((yield* Effect.flip(start)).message, "a built-in workflow named shipped");
      const { run } = yield* Live.use((live) => live.get(runId));
      const why = "version 1 of shipped, which this JeonGu does not have";
      assert.deepStrictEqual([run.status, run.detail, run.retired], ["waiting", why, true]);
    }).pipe(Effect.provide(runtime), ticking);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a built-in that defines a workflow of another name is not loaded", () =>
  Effect.gen(function* () {
    // Listed as `mission`, so only that name is kept to the app, but what it loads is `shipped`.
    const mission = { ...makeShipped(), name: "mission" };
    const { runtime } = yield* setup({ builtIns: [mission] });
    yield* Effect.gen(function* () {
      const live = yield* Live;
      const outcome = Effect.match({
        onFailure: (error: Workflows.WorkflowError) => error.message,
        onSuccess: () => "started",
      });
      const key = { idempotencyKey: "k" };
      const byApp = yield* outcome(startBuiltIn(live, mission, {}, key));
      const byAnyone = yield* outcome(live.start("shipped", {}, key));
      assert.deepStrictEqual(
        [byApp, byAnyone],
        [
          "mission could not be loaded: it defines shipped, a name not kept to the app.",
          "No workflow named shipped is registered.",
        ],
      );
    }).pipe(Effect.provide(runtime), ticking);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a schedule starts a workflow named like a bot team, unless it is a project's", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    const ticks = (name: string) =>
      `T3.workflow("${name}", { version: 1, payload: T3.Tick, triggers: [T3.every("1 minute")] }, () => Effect.void);\n`;
    yield* fileSystem.writeFileString(at("ticks.ts"), ticks("site-team") + ticks("other-team"));
    const started = yield* Live.use((live) =>
      Stream.filter(live.watch, ({ runs }) => runs.length > 0).pipe(
        Stream.runHead,
        Effect.timeoutOption("1 hour"),
      ),
    ).pipe(Effect.provide(runtime), ticking);
    const runs = Option.match(Option.flatten(started), {
      onNone: () => [],
      onSome: (update) => update.runs,
    });
    assert.deepStrictEqual([...new Set(runs.map((run) => run.workflow))], ["other-team"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
