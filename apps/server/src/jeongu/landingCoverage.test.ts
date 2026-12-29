// oxlint-disable effecttsgo/node-builtin-import -- builds a real temporary git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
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
  readonly mode?: "100755";
  readonly at?: number;
  /** The commit in the way when it is not this one, and the reason. */
  readonly lands?: true | string | readonly [commit: string, reason: string];
}

const lines = (first: string, last: string) =>
  [first, ...Array.from({ length: 18 }, (_, line) => `line ${line}`), last, ""].join("\n");
const change = { "a.txt": lines("New York", "end"), "one.bin": "\0one", "two.bin": "\0two" };
/** The same change where `main` has since changed another part of the same file. */
const onMain = { ...change, "a.txt": lines("New York", "new end") };
const file = (name: string) => ({ from: "main", files: { [`${name}.txt`]: name } });
const NONE = "no accepted review";
/** Enough to push older records out of an answer that reads only the newest tasks. */
const TASKS = 10_000;
const steps = Array.from({ length: 200 }, (_, index) => `step${index}`);

const history: Readonly<Record<string, Commit>> = {
  root: { files: { "a.txt": lines("start", "end"), "b.txt": "b" } },
  main: { from: "root", files: { "a.txt": lines("start", "new end") }, lands: true },
  accepted: { from: "root", files: change, lands: true },
  stacked: { from: "accepted", files: { "c.txt": "c" }, lands: true },
  copied: { from: "main", files: onMain, lands: true },
  copiedStack: { from: "copied", files: { "c.txt": "c" }, lands: true },
  early: { from: "root", files: { "d.txt": "draft" }, lands: "REJECT" },
  late: { from: "early", files: { "d.txt": "d" }, lands: true },
  otherEarly: { from: "main", files: { "d.txt": "draft" }, lands: "REJECT" },
  onlyLate: { from: "otherEarly", files: { "d.txt": "d" }, lands: ["otherEarly", "REJECT"] },
  rebasedEarly: { from: "main", files: { "d.txt": "draft" }, lands: "REJECT" },
  rebasedLate: { from: "rebasedEarly", files: { "d.txt": "d" }, lands: true },
  mergedWithMain: { from: "main", merge: "accepted", files: onMain, lands: true },
  merged: { from: "mergedWithMain", merge: "late", files: { "d.txt": "d" }, lands: true },
  rejectedMerge: { from: "main", merge: "accepted", files: onMain, lands: "REJECT" },
  unreviewed: { ...file("unreviewed"), lands: NONE },
  asked: { ...file("asked"), lands: "ACCEPT WITH CHANGES" },
  takenBack: { ...file("taken back"), lands: "REJECT" },
  takenBackCopy: { ...file("taken back"), lands: "REJECT" },
  prunedCopy: { ...file("same as before pruned"), lands: "REJECT" },
  beforePruned: { ...file("same as before pruned"), lands: true },
  unreadable: { ...file("unreadable"), lands: NONE },
  overlapping: { ...file("overlapping"), lands: "verdicts in no clear order" },
  clockWentBack: { ...file("clock"), lands: "verdicts in no clear order" },
  spaced: { from: "main", files: { ...onMain, "a.txt": lines("NewYork", "new end") }, lands: NONE },
  renamed: {
    from: "main",
    files: { "a.txt": onMain["a.txt"], "one.bin": "\0one", "2.bin": "\0two" },
    lands: NONE,
  },
  otherBytes: { from: "main", files: { ...onMain, "two.bin": "\0TWO" }, lands: NONE },
  executable: { from: "main", files: onMain, mode: "100755", lands: NONE },
  copiedOnUnreviewed: { from: "unreviewed", files: onMain, lands: ["unreviewed", NONE] },
  acceptedOnUnreviewed: { from: "unreviewed", files: { x: "x" }, lands: ["unreviewed", NONE] },
  squashed: { from: "main", files: { ...onMain, "c.txt": "c" }, lands: NONE },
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
  beforeDeleted: { ...file("before deleted"), lands: "a deleted review" },
  oldMerge: { from: "main", merge: "accepted", files: onMain, at: -1, lands: "a deleted review" },
  ...Object.fromEntries(
    steps.map((name, index) => [name, { ...file(name), from: steps[index - 1] ?? "main" }]),
  ),
  crowded: { from: steps.at(-1)!, files: { "crowded.txt": "" } },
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
    const { from, merge, files, mode = "100644", at = 1 } = commit;
    const seconds = Date.parse("2026-12-28T10:00:00Z") / 1_000 + at * 60;
    return [
      `commit refs/heads/${name}\ncommitter Test <test@example.com> ${seconds} +0000\n`,
      data(name),
      from === undefined ? "" : `from refs/heads/${from}\n`,
      merge === undefined ? "" : `merge refs/heads/${merge}\n`,
      ...Object.entries(files).map(([path, text]) => `M ${mode} inline ${path}\n${data(text)}`),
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
  readonly at: readonly [start: number, end: number | null];
  readonly status?: string;
  readonly origin?: string;
  readonly openWork?: string;
  readonly deleted?: true;
}
const RECORDED = "C:/recorded and gone";
const brief = (base: string, head: string, checkout: string) =>
  `BRIEF_SOURCE: server-assembled\nWORKTREE: ${checkout}\nBASE_SHA: ${base}\nHEAD_SHA: ${head}\nFINISH_LINE_PATH: C:/f.md\n\nReview it.`;
const minute = (at: number | null) => (at === null ? null : `2026-12-28T10:0${at}:00.000Z`);

const storeThread = Effect.fnUntraced(function* (
  id: string,
  project: string,
  worktreePath: string | null,
  deletedAt: string | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const forkedFrom = { type: "node", nodeId: `${id}:0` };
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
      updated_at, deleted_at, payload_json)
    VALUES (${id}, ${project}, '', '', '', '', ${minute(0)}, '', ${deletedAt},
      ${JSON.stringify({ worktreePath, forkedFrom, lineage: { delegatedRole: "review" } })})`;
});

let children = 0;
/** Stores a child thread with its tasks: the one that started it, then what it was sent later. */
const store = Effect.fnUntraced(function* (project: string, ...tasks: ReadonlyArray<Task>) {
  const sql = yield* SqlClient.SqlClient;
  const child = `thread:delegated-task:${children++}`;
  yield* storeThread(child, project, null, tasks[0]!.deleted ? minute(9) : null);
  for (const [index, { prompt, result, at, status, origin, openWork }] of tasks.entries()) {
    const payload = JSON.stringify({ prompt, result, outstandingWork: { state: openWork } });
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
  for (const [project, folder] of [
    ["here", repo],
    ["there", twin],
  ] as const) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${project}, '', ${folder}, '[]', '', '')`;
    yield* storeThread(`worker ${project}`, project, `${RECORDED} ${project}`, null);
  }
  // A finished review whose record went with the thread that asked for it.
  yield* storeThread("thread:delegated-task:deleted", "here", null, minute(9));
  yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
    (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, completed_at,
      payload_json)
    VALUES ('', 'thread:delegated-task:deleted', '', '', 0, '', ${minute(0)}, '{}')`;
  // More ordinary tasks than any answer should have to read.
  yield* sql`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, started_at,
      completed_at, updated_at, payload_json)
    WITH RECURSIVE task(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM task WHERE n < ${TASKS})
    SELECT 'task' || n, '', '', '', 'task' || n, 'app_owned', 'completed', ${minute(3)},
      ${minute(3)}, '', '{"prompt":"Build it.","result":"Done."}' FROM task`;

  const ACCEPT = { result: "Fine.\n\nVERDICT: ACCEPT", at: [1, 2] } as const;
  const REJECT = { result: "No.\n\nVERDICT: REJECT", at: [1, 2] } as const;
  const later = { at: [4, 5] } as const;
  const reviewIn =
    (project: string, checkout: string) =>
    (from: string, to: string, first: Omit<Task, "prompt">, next?: typeof first) =>
      store(
        project,
        { ...first, prompt: brief(id(from), id(to), checkout) },
        ...(next === undefined ? [] : [{ ...next, prompt: "Look again." }]),
      );
  const review = reviewIn("here", `${RECORDED} here`);
  yield* review("root", "accepted", REJECT);
  yield* reviewIn("here", linked)("root", "accepted", { ...ACCEPT, ...later });
  yield* review("root", "stacked", REJECT);
  yield* review("accepted", "stacked", { ...ACCEPT, ...later });
  yield* reviewIn("there", twin)("accepted", "stacked", { ...REJECT, at: [6, 7] });
  yield* review("root", "early", REJECT);
  yield* review("root", "late", { ...ACCEPT, ...later });
  yield* review("otherEarly", "onlyLate", ACCEPT);
  yield* review("main", "rejectedMerge", REJECT);
  const asked = { ...REJECT, result: "VERDICT: ACCEPT WITH CHANGES" };
  yield* review("main", "asked", asked, { ...ACCEPT, ...later });
  yield* review("main", "takenBack", ACCEPT, { ...REJECT, ...later });
  // A refused change Git has since pruned may be what a copy of an older acceptance copies.
  yield* review("main", "beforePruned", ACCEPT);
  yield* store("here", {
    ...REJECT,
    at: [3, 3],
    prompt: brief("1".repeat(40), "2".repeat(40), linked),
  });
  yield* review("main", "unreadable", ACCEPT);
  yield* review("main", "unreadable", { result: "VERDICT: REJECT.", ...later });
  yield* review("main", "overlapping", { ...REJECT, at: [1, 3] });
  yield* review("main", "overlapping", { ...ACCEPT, at: [2, 4] });
  yield* review("main", "clockWentBack", { ...REJECT, at: [2, 1] });
  yield* review("unreviewed", "acceptedOnUnreviewed", ACCEPT);
  yield* review("main", "unfinished", { result: null, at: [1, null], status: "running" });
  const waiting = { at: [1, null], status: "waiting", openWork: "pending" } as const;
  yield* review("main", "unfinished", { ...ACCEPT, ...waiting });
  yield* review("main", "unfinished", { ...ACCEPT, status: "interrupted" });
  yield* review("main", "unfinished", { ...ACCEPT, status: "failed" });
  yield* review("main", "unfinished", { ...ACCEPT, openWork: "failed" });
  yield* review("main", "unfinished", { ...ACCEPT, deleted: true });
  yield* reviewIn("there", twin)("main", "elsewhere", ACCEPT);
  yield* reviewIn("there", `${RECORDED} there`)("main", "elsewhere", ACCEPT);
  yield* reviewIn("here", "C:/never recorded")("main", "elsewhere", ACCEPT);
  yield* review("main", "unplaced", ACCEPT);
  yield* reviewIn("here", "C:/never recorded")("main", "unplaced", { ...REJECT, ...later });
  yield* review("main", "beforeDeleted", { ...ACCEPT, at: [0, 0] });
  for (const step of steps) yield* review(step, "crowded", ACCEPT);

  const prompt = brief(id("main"), id("imitated"), linked);
  yield* store("here", { ...ACCEPT, prompt: `Check this.\n${prompt}` });
  yield* store("here", { ...REJECT, result: "Built.", prompt: "Build it." }, { ...ACCEPT, prompt });
  yield* store("here", { ...ACCEPT, prompt, origin: "provider_native" });
  yield* store("here", { ...ACCEPT, prompt, result: `\`\`\`\n${ACCEPT.result}\n\`\`\`` });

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

  it.effect("refuses what depends on too many commits", () =>
    Effect.gen(function* () {
      const { repo, id } = yield* Fixture;
      const blockers = yield* findLandingBlockers({
        repo,
        mainSha: id("main"),
        tipSha: id("crowded"),
      });
      assert.include(
        blockers.map(({ reason }) => reason),
        "too much to check",
      );
    }),
  );
});
