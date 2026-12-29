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
  rebasedEarly: { from: "main", files: { "d.txt": "other draft" }, lands: NONE },
  rebasedLate: { from: "rebasedEarly", files: { "d.txt": "d" }, lands: true },
  mergedWithMain: { from: "main", merge: "accepted", files: onMain, lands: true },
  merged: { from: "mergedWithMain", merge: "late", files: { "d.txt": "d" }, lands: true },
  unreviewed: { ...file("unreviewed"), lands: NONE },
  asked: { ...file("asked"), lands: "ACCEPT WITH CHANGES" },
  takenBack: { ...file("taken back"), lands: "REJECT" },
  takenBackCopy: { ...file("taken back"), lands: "REJECT" },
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
  crowded: file("crowded"),
  ...Object.fromEntries(steps.map((name) => [name, file(name)])),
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
  const stream = Object.entries(commits).map(([name, { from, merge, files, mode = "100644" }]) =>
    [
      `commit refs/heads/${name}\ncommitter Test <test@example.com> 1700000000 +0000\n`,
      data(name),
      from === undefined ? "" : `from refs/heads/${from}\n`,
      merge === undefined ? "" : `merge refs/heads/${merge}\n`,
      ...Object.entries(files).map(([path, text]) => `M ${mode} inline ${path}\n${data(text)}`),
    ].join(""),
  );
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
const brief = (base: string, head: string) =>
  `BRIEF_SOURCE: server-assembled\nWORKTREE: C:/gone\nBASE_SHA: ${base}\nHEAD_SHA: ${head}\nFINISH_LINE_PATH: C:/f.md\n\nReview it.`;
const minute = (at: number | null) => (at === null ? null : `2026-12-28T10:0${at}:00.000Z`);

/** Stores a child thread with its tasks: the one that started it, then what it was sent later. */
const store = Effect.fnUntraced(function* (...tasks: ReadonlyArray<Task>) {
  const sql = yield* SqlClient.SqlClient;
  const [{ id: child }] = (yield* sql<{ readonly id: string }>`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
        updated_at, deleted_at, payload_json)
    SELECT 'child' || COUNT(*), '', '', '', '', '', '', '', ${tasks[0]!.deleted ? "x" : null},
      json_object('forkedFrom', json_object('nodeId', 'child' || COUNT(*) || ':0'))
    FROM orchestration_v2_projection_threads RETURNING thread_id AS id`) as [{ id: string }];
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

  const ACCEPT = { result: "Fine.\n\nVERDICT: ACCEPT", at: [1, 2] } as const;
  const REJECT = { result: "No.\n\nVERDICT: REJECT", at: [1, 2] } as const;
  const later = { at: [3, 4] } as const;
  const review = (from: string, to: string, first: Omit<Task, "prompt">, next?: typeof first) =>
    store(
      { ...first, prompt: brief(id(from), id(to)) },
      ...(next === undefined ? [] : [{ ...next, prompt: "Look again." }]),
    );
  yield* review("root", "accepted", REJECT);
  yield* review("root", "accepted", { ...ACCEPT, ...later });
  yield* review("root", "stacked", REJECT);
  yield* review("accepted", "stacked", { ...ACCEPT, ...later });
  yield* review("root", "early", REJECT);
  yield* review("root", "late", ACCEPT);
  const asked = { ...REJECT, result: "VERDICT: ACCEPT WITH CHANGES" };
  yield* review("main", "asked", asked, { ...ACCEPT, ...later });
  yield* review("main", "takenBack", ACCEPT);
  yield* review("main", "takenBack", { ...REJECT, ...later });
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

  const prompt = brief(id("main"), id("imitated"));
  yield* store({ ...ACCEPT, prompt: `Check this.\n${prompt}` });
  yield* store({ ...REJECT, result: "Built.", prompt: "Build it." }, { ...ACCEPT, prompt });
  yield* store({ ...ACCEPT, prompt, origin: "provider_native" });
  yield* store({ ...ACCEPT, prompt, result: `\`\`\`\n${ACCEPT.result}\n\`\`\`` });
  const other = build(NodePath.join(root, "other"), {
    main: { files: { "b.txt": "b" } },
    elsewhere: history.elsewhere!,
  });
  yield* store({ ...ACCEPT, prompt: brief(other("main"), other("elsewhere")) });
  for (const step of steps) yield* review(step, "crowded", ACCEPT);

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
      const blockers: ReadonlyArray<readonly [string, string]> =
        lands === true ? [] : typeof lands === "string" ? [[tip, lands]] : [lands];
      assert.deepStrictEqual(
        yield* findLandingBlockers({ repo, mainSha: id("main"), tipSha: id(tip) }),
        blockers.map(([commit, reason]) => ({ commit: id(commit), reason })),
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
