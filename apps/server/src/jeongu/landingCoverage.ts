// Whether a version may land. Its latest verdict has to be an acceptance, in a review this server set
// up, of work that started from `main` or from another version that may land. An exact copy of an
// accepted change and a merge Git makes by itself count too, if what they start from may land.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { execGitRo, isAncestorCommit, readServerReviewBrief } from "../mcp/gitReviewBrief.ts";
import { parseVerdict, type Verdict } from "../orchestration-v2/ProposalGate.ts";

/** A landing that depends on more commits than this is refused. */
const MAX_COMMITS = 200;
/** A copy of a change is looked for in this many commits, and compared with this many reviews. */
const MAX_COPIED_COMMITS = 50;
const MAX_COMPARED_REVIEWS = 50;
/** Only the newest finished tasks are read, so older acceptances stop counting. */
const MAX_TASKS = 10_000;

export class LandingGitError extends Schema.TaggedError<LandingGitError>()("LandingGitError", {
  command: Schema.String,
  exitCode: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not check what may land: \`git ${this.command}\` exited with ${this.exitCode}.`;
  }
}

type Refusal =
  | "no accepted review"
  | Exclude<Verdict, "ACCEPT">
  | "verdicts in no clear order"
  | "not the merge Git makes"
  | "too much to check";

export interface LandingBlocker {
  readonly commit: string;
  readonly reason: Refusal;
}

/** A verdict on one version, given at some moment between the two times. */
interface Review {
  /** What the reviewed change starts from. For a copy, where it starts there, if it is all there. */
  readonly base: string | undefined;
  readonly head: string;
  readonly verdict: Verdict;
  readonly startedAt: string;
  readonly endedAt: string;
}

type CommitFacts =
  | { readonly kind: "on main" | "over the limit" }
  | { readonly kind: "merge"; readonly parents: ReadonlyArray<string>; readonly isClean: boolean }
  /** Every review of this version, or of each version whose change this commit is a copy of. */
  | { readonly kind: "change"; readonly reviewed: ReadonlyArray<ReadonlyArray<Review>> };

/** Reviews can overlap, so the latest verdict is any that no other review began after. */
function judgeReviews(reviews: ReadonlyArray<Review>): Refusal | ReadonlyArray<string> {
  const latest = reviews.filter(
    ({ endedAt }) => !reviews.some(({ startedAt }) => startedAt > endedAt),
  );
  const verdicts = new Set(latest.map(({ verdict }) => verdict));
  // None is latest when the clock was set back and a review seems to have ended before it began.
  if (latest.length === 0 || (verdicts.has("ACCEPT") && verdicts.size > 1))
    return "verdicts in no clear order";
  const bases: Array<string> = [];
  for (const { verdict, base } of latest) {
    if (verdict !== "ACCEPT") return verdict;
    if (base === undefined) return "no accepted review";
    bases.push(base);
  }
  return bases;
}

/** Why a commit may not land, or what it starts from, which then has to be able to land as well. */
function judge(commit: CommitFacts): Refusal | ReadonlyArray<string> {
  switch (commit.kind) {
    case "on main":
      return [];
    case "over the limit":
      return "too much to check";
    case "merge":
      return commit.isClean ? commit.parents : "not the merge Git makes";
    case "change": {
      const answers = commit.reviewed.map(judgeReviews);
      const starts = answers.find((answer) => typeof answer !== "string");
      return starts ?? answers[0] ?? "no accepted review";
    }
  }
}

const readReviews = Effect.fn("LandingCoverage.readReviews")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [oldest] = yield* sql<{ readonly endedAt: string | null }>`
    SELECT completed_at AS endedAt FROM orchestration_v2_projection_subagents
    WHERE origin = 'app_owned' ORDER BY completed_at DESC LIMIT 1 OFFSET ${MAX_TASKS}
  `;
  const unreadUntil = oldest?.endedAt ?? "";
  // The task that started a thread holds the server's brief. Later ones hold what someone typed.
  const rows = yield* sql<{
    readonly brief: string;
    readonly answer: string;
    readonly isReview: 0 | 1;
    readonly startedAt: string;
    readonly endedAt: string;
  }>`
    SELECT json_extract(first.payload_json, '$.prompt') AS brief,
      json_extract(task.payload_json, '$.result') AS answer,
      task.subagent_id = first.subagent_id AND task.status = 'completed'
        AND child.deleted_at IS NULL
        AND COALESCE(json_extract(task.payload_json, '$.outstandingWork.state'), 'completed')
          = 'completed' AS isReview,
      COALESCE(task.started_at, '') AS startedAt, COALESCE(task.completed_at, '9') AS endedAt
    FROM orchestration_v2_projection_subagents AS task
    JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
    JOIN orchestration_v2_projection_subagents AS first
      ON first.subagent_id = json_extract(child.payload_json, '$.forkedFrom.nodeId')
    WHERE task.origin = 'app_owned' AND first.origin = 'app_owned'
      AND COALESCE(task.completed_at, '9') > ${unreadUntil}
      AND json_type(task.payload_json, '$.result') = 'text'
      AND instr(json_extract(first.payload_json, '$.prompt'), 'BRIEF_SOURCE: server-assembled') > 0
  `;
  return rows.flatMap(({ brief, answer, isReview, startedAt, endedAt }): Array<Review> => {
    const range = readServerReviewBrief(brief);
    const verdict = parseVerdict(answer);
    if (range === undefined || verdict === null) return [];
    // An answer to a typed message, or from a review that was cut short or deleted, can take an
    // acceptance back but never give one. Neither can a review that began among the unread ones.
    if (verdict === "ACCEPT" && !(isReview === 1 && startedAt > unreadUntil)) return [];
    return [{ base: range.baseSha, head: range.headSha, verdict, startedAt, endedAt }];
  });
}, NodeSqliteClient.readOnly);

const git = Effect.fn("LandingCoverage.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  input?: string,
) {
  const { code, stdout, stderr } = yield* execGitRo(cwd, args, input);
  if (code === 0) return stdout.trimEnd();
  return yield* new LandingGitError({ command: args[0]!, exitCode: code, cause: stderr });
});

/**
 * An empty repository in a temporary folder that borrows the objects of `repo`. What Git makes is
 * written there, and the merge drivers, attributes and replaced commits of `repo` do not apply.
 */
const borrowObjects = Effect.fn("LandingCoverage.borrowObjects")(function* (repo: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const where = ["--path-format=absolute", "--show-object-format", "--git-path", "objects"];
  const [format, objects] = (yield* git(repo, ["rev-parse", ...where])).split("\n");
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-landing-" });
  yield* git(folder, ["init", "--quiet", "--template=", `--object-format=${format}`]);
  yield* fs.writeFileString(path.join(folder, ".git/objects/info/alternates"), `${objects}\n`);
  return folder;
});

/** Whether Git ends up with exactly this tree, which names every byte, path and mode in it. */
const mergesTo = Effect.fn("LandingCoverage.mergesTo")(function* (
  folder: string,
  tree: string,
  args: ReadonlyArray<string>,
) {
  const { code, stdout, stderr } = yield* execGitRo(folder, [
    "merge-tree",
    "--write-tree",
    ...args,
  ]);
  // A conflict also exits with 1, but only after it names a tree.
  if (code === 0 || (code === 1 && stdout !== "")) return code === 0 && stdout.trimEnd() === tree;
  return yield* new LandingGitError({ command: "merge-tree", exitCode: code, cause: stderr });
});

/** The paths each range touches, or nothing for a range whose commits are not in this repository. */
const pathsOf = Effect.fn("LandingCoverage.pathsOf")(function* (
  folder: string,
  ranges: ReadonlyArray<Pick<Review, "base" | "head">>,
) {
  const names = ranges.map(({ base, head }) => `${head} ${base}`);
  const format = ["-r", "--no-renames", "--name-status", "--format=%x00%H %P"];
  const listed = yield* git(folder, ["diff-tree", "--stdin", ...format], `${names.join("\n")}\n`);
  const found = new Map(
    listed.split("\0").map((entry) => {
      const [name = "", paths = ""] = entry.trimEnd().split("\n\n");
      return [name, paths];
    }),
  );
  return names.map((name) => found.get(name) ?? "");
});

/**
 * The commits that keep `tipSha` from landing on `mainSha`, with the reason for each. It may land
 * when there are none. A limit that is hit adds a commit, and what fails is an error, so neither
 * lets anything land.
 */
export const findLandingBlockers = Effect.fn("LandingCoverage.findBlockers")(function* (input: {
  readonly repo: string;
  readonly mainSha: string;
  readonly tipSha: string;
}) {
  const folder = yield* borrowObjects(input.repo);
  const resolve = (id: string) =>
    git(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`]);
  const main = yield* resolve(input.mainSha);
  const tip = yield* resolve(input.tipSha);
  const reviews = yield* readReviews();
  const byHead = Map.groupBy(reviews, ({ head }) => head);
  const reviewedPaths = yield* Effect.cached(pathsOf(folder, reviews));
  // What a commit starts from is added while the loop below runs, and so visited too.
  const needed = new Set([tip]);

  const readCommit = Effect.fn("LandingCoverage.readCommit")(function* (
    commit: string,
  ): Effect.fn.Return<CommitFacts, LandingGitError> {
    if (needed.size > MAX_COMMITS) return { kind: "over the limit" };
    if (yield* isAncestorCommit(folder, commit, main)) return { kind: "on main" };
    const own = byHead.get(commit);
    if (own !== undefined) return { kind: "change", reviewed: [own] };

    const format = ["--first-parent", "--no-commit-header", "--format=%T %P"];
    const range = [`--max-count=${MAX_COPIED_COMMITS}`, commit, `^${main}`];
    const listed = yield* git(folder, ["rev-list", ...format, ...range]);
    const line = listed.split("\n").map((entry) => entry.split(" "));
    const [tree = "", ...parents] = line[0]!;
    if (parents.length > 1) {
      const isClean = parents.length === 2 && (yield* mergesTo(folder, tree, parents));
      return { kind: "merge", parents, isClean };
    }

    const starts: Array<string> = [];
    for (const [, ...from] of line) {
      if (from.length !== 1) break;
      starts.push(...from);
    }
    const paths = yield* pathsOf(
      folder,
      starts.map((start) => ({ base: start, head: commit })),
    );
    const reviewed = yield* reviewedPaths;
    const similar = starts.flatMap((start, index) =>
      reviews
        .filter((_, review) => paths[index] !== "" && reviewed[review] === paths[index])
        .map((review) => ({ start, review })),
    );
    if (similar.length > MAX_COMPARED_REVIEWS) return { kind: "over the limit" };
    const copied = yield* Effect.filter(
      similar,
      ({ start, review: { base, head } }) =>
        mergesTo(folder, tree, ["-Xno-renames", `--merge-base=${base}`, start, head]),
      { concurrency: 4 },
    );
    return {
      kind: "change",
      reviewed: [...Map.groupBy(copied, ({ start }) => start)].map(([start, found]) => {
        const heads = new Set(found.map(({ review }) => review.head));
        const whole = new Set(found.map(({ review }) => review));
        return reviews
          .filter(({ head }) => heads.has(head))
          .map((review) => ({ ...review, base: whole.has(review) ? start : undefined }));
      }),
    };
  });

  const blockers: Array<LandingBlocker> = [];
  for (const commit of needed) {
    const answer = judge(yield* readCommit(commit));
    if (typeof answer === "string") blockers.push({ commit, reason: answer });
    else for (const start of answer) needed.add(start);
  }
  return blockers;
}, Effect.scoped);
