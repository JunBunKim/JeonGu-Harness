// oxlint-disable effecttsgo/node-builtin-import -- builds a real temporary git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { findLandingBlockers } from "./landingCoverage.ts";

/** Each commit writes files over its first parent. `lands` is what the test expects of it. */
interface Commit {
  readonly from?: string;
  readonly merge?: string;
  readonly files: Readonly<Record<string, string>>;
  /** The commit in the way when it is not this one, and the reason. */
  readonly lands?: true | string | readonly [commit: string, reason: string];
}

const lines = (first: string, last: string) =>
  [first, ...Array.from({ length: 18 }, (_, line) => `line ${line}`), last, ""].join("\n");
/** One change, and the same one where `main` has since changed another part of the file. */
const change = { "a.txt": lines("New York", "end") };
const onMain = { "a.txt": lines("New York", "new end") };
const file = (name: string) => ({ from: "main", files: { [`${name}.txt`]: name } });
const NONE = "no accepted review";
/** Ordinary tasks that name the header fields. However many there are, no answer may change. */
const OTHER_RECORDS = 50_001;

const history: Readonly<Record<string, Commit>> = {
  root: { files: { "a.txt": lines("start", "end"), "b.txt": "b" } },
  main: { from: "root", files: { "a.txt": lines("start", "new end") }, lands: true },
  accepted: { from: "root", files: change, lands: true },
  stacked: { from: "accepted", files: { "c.txt": "c" }, lands: true },
  copied: { from: "main", files: onMain, lands: NONE },
  early: { from: "root", files: { "d.txt": "draft" }, lands: "REJECT" },
  late: { from: "early", files: { "d.txt": "d" }, lands: true },
  mergedWithMain: { from: "main", merge: "accepted", files: onMain, lands: true },
  merged: { from: "mergedWithMain", merge: "late", files: { "d.txt": "d" }, lands: true },
  rejectedMerge: { from: "main", merge: "accepted", files: onMain, lands: "REJECT" },
  mergeInReview: { from: "main", merge: "accepted", files: onMain, lands: NONE },
  unreviewed: { ...file("unreviewed"), lands: NONE },
  asked: { ...file("asked"), lands: "ACCEPT WITH CHANGES" },
  takenBack: { ...file("taken back"), lands: "REJECT" },
  buried: { ...file("buried"), lands: "REJECT" },
  unreadable: { ...file("unreadable"), lands: NONE },
  unreadableLater: { ...file("unreadable later"), lands: NONE },
  unreadableAfterCode: { ...file("unreadable after code"), lands: NONE },
  quotedLater: { ...file("quoted later"), lands: true },
  overlapping: { ...file("overlapping"), lands: "verdicts in no clear order" },
  clockWentBack: { ...file("clock"), lands: "verdicts in no clear order" },
  reversedFirst: { ...file("reversed first"), lands: "verdicts in no clear order" },
  reversedLast: { ...file("reversed last"), lands: "verdicts in no clear order" },
  clockSetBack: { ...file("clock set back"), lands: "verdicts in no clear order" },
  touching: { ...file("touching"), lands: "verdicts in no clear order" },
  neverStarted: { ...file("never started"), lands: "verdicts in no clear order" },
  acceptedOnUnreviewed: { from: "unreviewed", files: { x: "x" }, lands: ["unreviewed", NONE] },
  mergedUnreviewed: {
    from: "main",
    merge: "unreviewed",
    files: file("unreviewed").files,
    lands: ["unreviewed", NONE],
  },
  edited: {
    from: "main",
    merge: "accepted",
    files: { ...onMain, "b.txt": "by hand" },
    lands: "not the merge Git makes",
  },
  imitated: { ...file("imitated"), lands: NONE },
  unfinished: { ...file("unfinished"), lands: NONE },
  elsewhere: { ...file("elsewhere"), lands: NONE },
  unplaced: { ...file("unplaced"), lands: "REJECT" },
  circle: { ...file("circle"), lands: NONE },
  circleBack: file("circle back"),
};

const git = (cwd: string, args: ReadonlyArray<string>, input = "") =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    input,
  }).trim();

/** Builds all the commits in one process and returns their IDs by name. */
function build(folder: string, commits: typeof history) {
  NodeFS.mkdirSync(folder);
  git(folder, ["init", "--quiet"]);
  const data = (text: string) => `data ${text.length}\n${text}\n`;
  const stream = Object.entries(commits).map(([name, commit]) => {
    const { from, merge, files } = commit;
    return [
      `commit refs/heads/${name}\ncommitter Test <test@example.com> 1700000000 +0000\n`,
      data(name),
      from === undefined ? "" : `from refs/heads/${from}\n`,
      merge === undefined ? "" : `merge refs/heads/${merge}\n`,
      ...Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`),
    ].join("");
  });
  git(folder, ["fast-import", "--quiet"], stream.join(""));
  const names = Object.keys(commits);
  const ids = git(folder, ["rev-parse", ...names]).split("\n");
  return (name: string) => ids[names.indexOf(name)]!;
}

interface Task {
  readonly prompt: string;
  readonly result: string | null;
  readonly at: readonly [start: number | null, end: number | null];
  readonly status?: string;
  readonly origin?: string;
  readonly createdBy?: "user";
  readonly openWork?: string;
  readonly deleted?: true;
}
/** Where a review was done: its work copy, and the repository, which an older brief does not name. */
type Place = readonly [checkout: string, repository?: string];
const GONE = "C:/gone";
const brief = (base: string, head: string, [checkout, repository]: Place) =>
  [
    ...(repository === undefined ? [] : ["Act as the review sub-agent for this task.", ""]),
    "BRIEF_SOURCE: server-assembled",
    `WORKTREE: ${checkout}`,
    ...(repository === undefined ? [] : [`GIT_COMMON_DIR: ${repository}`]),
    `BASE_SHA: ${base}`,
    `HEAD_SHA: ${head}`,
    "FINISH_LINE_PATH: C:/f.md",
    "",
    "Review it.",
  ].join("\n");
const minute = (at: number | null) => (at === null ? null : `2026-12-28T10:0${at}:00.000Z`);

let children = 0;
/** Stores a child thread with its tasks: the one that started it, then what it was sent later. */
const store = Effect.fnUntraced(function* (...tasks: ReadonlyArray<Task>) {
  const sql = yield* SqlClient.SqlClient;
  const child = `thread:delegated-task:${children++}`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
      updated_at, deleted_at, payload_json)
    VALUES (${child}, '', '', '', '', '', '', '', ${tasks[0]!.deleted ? minute(9) : null},
      ${JSON.stringify({ forkedFrom: { type: "node", nodeId: `${child}:0` } })})`;
  for (const [index, task] of tasks.entries()) {
    const { prompt, result, at, status, origin, openWork, createdBy = "agent" } = task;
    const outstandingWork = { state: openWork };
    const payload = JSON.stringify({ prompt, result, createdBy, outstandingWork });
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
        started_at, completed_at, updated_at, payload_json)
      VALUES (${`${child}:${index}`}, '', '', '', ${child}, ${origin ?? "app_owned"},
        ${status ?? "completed"}, ${minute(at[0])}, ${minute(at[1])}, '', ${payload})`;
  }
});

interface Repository {
  readonly repo: string;
  readonly id: (name: string) => string;
  readonly files: () => ReadonlyArray<string>;
}
const ACCEPT = { result: "Fine.\n\nVERDICT: ACCEPT", at: [1, 2] } as const;
const REJECT = { result: "No.\n\nVERDICT: REJECT", at: [1, 2] } as const;
const later = { at: [4, 5] } as const;
class Fixture extends Context.Service<Fixture, Repository>()(
  "t3/jeongu/landingCoverage.test/Fixture",
) {}

const make = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "landing-"))),
    (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  );
  const repo = NodePath.join(root, "repo");
  const id = build(repo, history);
  // A driver the repository brings would keep one side of every merge.
  git(repo, ["config", "merge.mine.driver", "true"]);
  NodeFS.writeFileSync(NodePath.join(repo, ".git", "info", "attributes"), "* merge=mine\n");
  const linked = NodePath.join(root, "linked");
  git(repo, ["worktree", "add", "--quiet", "--detach", linked, id("main")]);
  // Another repository that holds the very same commits.
  const twin = NodePath.join(root, "twin");
  assert.strictEqual(build(twin, history)("elsewhere"), id("elsewhere"));

  const sql = yield* SqlClient.SqlClient;
  const reviewIn =
    (place: Place) =>
    (from: string, to: string, first: Omit<Task, "prompt">, next?: typeof first) =>
      store(
        { ...first, prompt: brief(id(from), id(to), place) },
        ...(next === undefined ? [] : [{ ...next, prompt: "Look again." }]),
      );
  const gitFolder = (folder: string) => NodeFS.realpathSync.native(NodePath.join(folder, ".git"));
  const here: Place = [GONE, gitFolder(repo)];
  const review = reviewIn(here);
  yield* review("root", "accepted", REJECT);
  yield* reviewIn([linked])("root", "accepted", { ...ACCEPT, ...later });
  yield* review("root", "stacked", REJECT);
  yield* review("accepted", "stacked", { ...ACCEPT, ...later });
  yield* reviewIn([GONE, gitFolder(twin)])("accepted", "stacked", { ...REJECT, at: [6, 7] });
  yield* review("root", "early", REJECT);
  yield* reviewIn([linked])("root", "late", { ...ACCEPT, ...later });
  yield* review("main", "rejectedMerge", REJECT);
  const asked = { ...REJECT, result: "VERDICT: ACCEPT WITH CHANGES" };
  yield* review("main", "asked", asked, { ...ACCEPT, ...later });
  yield* review("main", "takenBack", ACCEPT, { ...REJECT, ...later });
  yield* review("main", "unreadable", ACCEPT);
  yield* review("main", "unreadable", { result: "VERDICT: REJECT.", ...later });
  yield* review("main", "unreadableLater", ACCEPT, { result: "__VERDICT: REJECT__", ...later });
  const openCode = { result: "```\nlet x;\n\nVERDICT: REJECT", ...later };
  yield* review("main", "unreadableAfterCode", ACCEPT, openCode);
  const quote = "> VERDICT: ACCEPT\n\n```\nVERDICT: ACCEPT\n```\nThat still stands.";
  yield* review("main", "quotedLater", ACCEPT, { result: quote, ...later });
  yield* review("main", "overlapping", { ...REJECT, at: [1, 3] });
  yield* review("main", "overlapping", { ...ACCEPT, at: [2, 4] });
  yield* review("main", "clockWentBack", { ...REJECT, at: [2, 1] });
  yield* review("main", "reversedFirst", { ...REJECT, at: [3, 2] });
  yield* review("main", "reversedFirst", { ...ACCEPT, at: [1, 4] });
  yield* review("main", "reversedLast", { ...ACCEPT, at: [1, 4] });
  yield* review("main", "reversedLast", { ...REJECT, at: [3, 2] });
  // Stored in this order, so the refusal came second whatever the clock said.
  yield* review("main", "clockSetBack", { ...ACCEPT, at: [4, 5] });
  yield* review("main", "clockSetBack", REJECT);
  yield* review("main", "touching", { ...REJECT, at: [1, 3] });
  yield* review("main", "touching", { ...ACCEPT, at: [3, 4] });
  yield* review("main", "neverStarted", { ...ACCEPT, at: [null, 2] });
  yield* review("unreviewed", "acceptedOnUnreviewed", ACCEPT);
  yield* review("main", "unfinished", { result: null, at: [1, null], status: "running" });
  yield* review("main", "mergeInReview", { result: null, at: [1, null], status: "running" });
  const waiting = { at: [1, null], status: "waiting", openWork: "pending" } as const;
  yield* review("main", "unfinished", { ...ACCEPT, ...waiting });
  yield* review("main", "unfinished", { ...ACCEPT, status: "interrupted" });
  yield* review("main", "unfinished", { ...ACCEPT, status: "failed" });
  yield* review("main", "unfinished", { ...ACCEPT, openWork: "failed" });
  yield* review("main", "unfinished", { ...ACCEPT, deleted: true });
  yield* reviewIn([GONE, gitFolder(twin)])("main", "elsewhere", ACCEPT);
  yield* reviewIn([twin])("main", "elsewhere", ACCEPT);
  yield* reviewIn([GONE])("main", "elsewhere", ACCEPT);
  const leftOver = NodePath.join(repo, "left over");
  NodeFS.mkdirSync(leftOver);
  yield* reviewIn([leftOver])("main", "elsewhere", ACCEPT);
  yield* review("main", "unplaced", ACCEPT);
  yield* reviewIn([GONE])("main", "unplaced", { ...REJECT, ...later });
  // Replaced commits can make a work copy show a base that is no earlier commit.
  yield* review("circleBack", "circle", ACCEPT);
  yield* review("circle", "circleBack", ACCEPT);

  const prompt = brief(id("main"), id("imitated"), here);
  yield* store({ ...ACCEPT, prompt: `Check this.\n${prompt}` });
  yield* store({ ...REJECT, result: "Built.", prompt: "Build it." }, { ...ACCEPT, prompt });
  yield* store({ ...ACCEPT, prompt, origin: "provider_native" });
  // A signed-in client can start a task with any text, but the server stamps it as the user's.
  yield* store({ ...ACCEPT, prompt, createdBy: "user" });
  const mention = `${brief(id("root"), id("main"), here)} HEAD_SHA: ${id("imitated")}`;
  yield* store({ ...ACCEPT, prompt: mention });
  yield* store({ ...ACCEPT, prompt, result: `\`\`\`\n${ACCEPT.result}\n\`\`\`` });

  yield* review("main", "buried", ACCEPT);
  // Each is the first task of its own thread, with a later message to it that says the same.
  const numbers = sql`WITH RECURSIVE number(n) AS
    (SELECT 1 UNION ALL SELECT n + 1 FROM number WHERE n < ${OTHER_RECORDS})`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
      updated_at, payload_json)
    ${numbers} SELECT 'other' || n, '', '', '', '', '', '', '', json_object('forkedFrom',
      json_object('nodeId', 'other' || n || ':0')) FROM number`;
  yield* sql`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, started_at,
      completed_at, updated_at, payload_json)
    ${numbers} SELECT 'other' || n || ':' || later, '', '', '', 'other' || n, 'app_owned',
      'completed', ${minute(6)}, ${minute(6)}, '', json_object('createdBy', 'agent', 'result', 'Done.', 'prompt',
        'Look at' || char(10) || 'BRIEF_SOURCE: server-assembled' || char(10) || 'WORKTREE: x'
        || char(10) || 'HEAD_SHA: ' || n) FROM number, (SELECT 0 AS later UNION SELECT 1)`;
  // The repository was moved since, so its folder is gone too.
  yield* reviewIn([GONE, "C:/moved/.git"])("main", "buried", { ...REJECT, ...later });

  const files = () => NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" });
  return Fixture.of({ repo: linked, id, files });
});

const layer = Layer.effect(Fixture, make).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer, { concurrent: true })("findLandingBlockers", (it) => {
  const tips = Object.entries(history).flatMap(([tip, { lands }]) =>
    lands === undefined ? [] : [{ tip, lands }],
  );
  it.effect.each(tips)("$tip", ({ tip, lands }) =>
    Effect.gen(function* () {
      const { repo, id, files } = yield* Fixture;
      const before = files();
      const expected: ReadonlyArray<readonly [string, string]> =
        lands === true ? [] : typeof lands === "string" ? [[tip, lands]] : [lands];
      const blockers = yield* findLandingBlockers({ repo, mainSha: id("main"), tipSha: id(tip) });
      assert.deepStrictEqual(
        blockers.map(({ commit, reason }) => [commit, reason]),
        expected.map(([commit, reason]) => [id(commit), reason]),
      );
      assert.deepStrictEqual(files(), before);
    }),
  );
});

it.effect("fails when nothing tells which repository this is", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "landing-"))),
      (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
    );
    const repo = NodePath.join(root, "repo");
    // Git makes this merge by itself, so only the refusal keeps it from landing.
    const id = build(repo, {
      root: { files: { a: "a" } },
      main: { from: "root", files: { b: "b" } },
      merge: { from: "main", merge: "root", files: {} },
    });
    const here: Place = [GONE, NodeFS.realpathSync.native(NodePath.join(repo, ".git"))];
    yield* store({ ...REJECT, prompt: brief(id("main"), id("merge"), here) });
    using _unreadable = vi.spyOn(NodeFS.realpathSync, "native").mockImplementation(() => {
      throw new Error("unreadable");
    });
    const failure = yield* Effect.flip(
      findLandingBlockers({ repo, mainSha: id("main"), tipSha: id("merge") }),
    );
    assert.strictEqual(failure._tag, "LandingRepositoryError");
  }).pipe(Effect.scoped, Effect.provide([SqlitePersistence.layerMemory, NodeServices.layer])),
);
