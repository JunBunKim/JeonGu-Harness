// Whether a version may land. Its latest verdict has to be an acceptance, in a review this server set
// up, of work that started from `main` or from another version that may land. An exact copy of an
// accepted change and a merge Git makes by itself count too, if what they start from may land.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { execGitRo, isAncestorCommit, readServerReviewBrief } from "../mcp/gitReviewBrief.ts";
import { parseVerdict, type Verdict } from "../orchestration-v2/ProposalGate.ts";
import { isSamePath } from "./reviewTransfer.ts";

/** A landing that depends on more commits than this is refused. */
const MAX_COMMITS = 200;
/**
 * How many reviewed changes, and how many commits and like changes, are searched for what a copy was
 * copied from. What is left out can only mean a refusal.
 */
const MAX_REVIEWED_CHANGES = 2_000;
const MAX_COPY_SEARCH = 50;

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
  | "a deleted review"
  | "too much to check";

export interface LandingBlocker {
  readonly commit: string;
  readonly reason: Refusal;
}

/** An answer on one version, given at some moment between the two times. */
interface Review {
  /** What the reviewed change starts from. For a copy, where it starts there, if it is all there. */
  readonly base: string | undefined;
  readonly verdict: "ACCEPT" | Refusal;
  readonly startedAt: string;
  readonly endedAt: string;
}

/** What one way to land starts from, all of which has to be able to land too, or why it is closed. */
type Way = Refusal | ReadonlyArray<string>;

/** Reviews can overlap, so the latest verdict is any that no other review began after. */
function wayOfReviews(reviews: ReadonlyArray<Review>): Way {
  if (reviews.length === 0) return "no accepted review";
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

/** What keeps `tip` from landing by the way with the least in it. Empty when one way is open. */
function decide(
  tip: string,
  waysOf: ReadonlyMap<string, ReadonlyArray<Way>>,
): ReadonlyArray<LandingBlocker> {
  const decided = new Map<string, ReadonlyArray<LandingBlocker>>();
  const visit = (commit: string): ReadonlyArray<LandingBlocker> => {
    const before = decided.get(commit);
    if (before !== undefined) return before;
    // A commit that came back to itself would be in its own way.
    decided.set(commit, [{ commit, reason: "no accepted review" }]);
    const kept = waysOf
      .get(commit)!
      .map((way) =>
        typeof way === "string" ? [{ commit, reason: way }] : [...new Set(way.flatMap(visit))],
      );
    const least = kept.toSorted((left, right) => left.length - right.length)[0]!;
    decided.set(commit, least);
    return least;
  };
  return visit(tip);
}

/** Every answer given on one version. There is no limit, because a missed refusal would let it land. */
const readAnswers = Effect.fn("LandingCoverage.readAnswers")(function* (version: string) {
  const sql = yield* SqlClient.SqlClient;
  // The task that started a thread holds the server's brief. Later ones hold what someone typed.
  // CROSS JOIN fixes the order: left to choose, SQLite reads the brief behind every stored task.
  return yield* sql<{
    readonly brief: string;
    readonly projectId: string;
    readonly answer: string | null;
    readonly isWhole: 0 | 1;
    readonly startedAt: string;
    readonly endedAt: string;
  }>`
    SELECT json_extract(first.payload_json, '$.prompt') AS brief, child.project_id AS projectId,
      json_extract(task.payload_json, '$.result') AS answer,
      task.subagent_id = first.subagent_id AND task.status = 'completed'
        AND child.deleted_at IS NULL
        AND COALESCE(json_extract(task.payload_json, '$.outstandingWork.state'), 'completed')
          = 'completed' AS isWhole,
      COALESCE(task.started_at, '') AS startedAt, COALESCE(task.completed_at, '9') AS endedAt
    FROM orchestration_v2_projection_subagents AS first
    CROSS JOIN orchestration_v2_projection_threads AS child ON child.thread_id = first.child_thread_id
      AND json_extract(child.payload_json, '$.forkedFrom.nodeId') = first.subagent_id
    CROSS JOIN orchestration_v2_projection_subagents AS task
      ON task.child_thread_id = child.thread_id AND task.origin = 'app_owned'
    WHERE first.origin = 'app_owned'
      AND instr(json_extract(first.payload_json, '$.prompt'), ${`HEAD_SHA: ${version}`}) > 0
  `;
}, NodeSqliteClient.readOnly);

/** The newest reviewed changes, as `head base`. They only suggest what a copy was copied from. */
const readReviewedChanges = Effect.fn("LandingCoverage.readReviewedChanges")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly brief: string }>`
    SELECT json_extract(first.payload_json, '$.prompt') AS brief
    FROM orchestration_v2_projection_subagents AS first
    JOIN orchestration_v2_projection_threads AS child ON child.thread_id = first.child_thread_id
      AND json_extract(child.payload_json, '$.forkedFrom.nodeId') = first.subagent_id
    WHERE first.origin = 'app_owned'
      AND instr(json_extract(first.payload_json, '$.prompt'), 'HEAD_SHA: ') > 0
    ORDER BY first.started_at DESC LIMIT ${MAX_REVIEWED_CHANGES}
  `;
  return rows.flatMap(({ brief }) => {
    const change = readServerReviewBrief(brief);
    return change === undefined ? [] : [`${change.headSha} ${change.baseSha}`];
  });
}, NodeSqliteClient.readOnly);

/**
 * When the last review ended whose record is gone, by the folder of its project. Deleting the thread
 * that asked for a review takes the brief and the answer with it, and leaves only the times.
 */
const readDeletedReviews = Effect.fn("LandingCoverage.readDeletedReviews")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly projectRoot: string | null; readonly endedAt: string }>`
    SELECT project.workspace_root AS projectRoot, MAX(COALESCE(
      (SELECT MAX(turn.completed_at) FROM orchestration_v2_projection_provider_turns AS turn
        WHERE turn.thread_id = child.thread_id), child.deleted_at)) AS endedAt
    FROM orchestration_v2_projection_threads AS child
    LEFT JOIN projection_projects AS project ON project.project_id = child.project_id
    WHERE child.deleted_at IS NOT NULL AND child.thread_id LIKE 'thread:delegated-task:%'
      AND COALESCE(json_extract(child.payload_json, '$.lineage.delegatedRole'), 'review') = 'review'
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS task
        WHERE task.child_thread_id = child.thread_id)
    GROUP BY child.project_id
  `;
}, NodeSqliteClient.readOnly);

/** The folder of the project, if JeonGu gave one of its threads `checkout` to work in. */
const projectFolderOf = Effect.fn("LandingCoverage.projectFolderOf")(function* (
  projectId: string,
  checkout: string,
) {
  const sql = yield* SqlClient.SqlClient;
  // Matches orchestration_v2_projection_threads_worktree_path_key_idx.
  const rows = yield* sql<{ readonly folder: string }>`
    SELECT project.workspace_root AS folder FROM orchestration_v2_projection_threads AS thread
    JOIN projection_projects AS project ON project.project_id = thread.project_id
    WHERE thread.project_id = ${projectId} AND CASE WHEN json_valid(payload_json)
        THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
      END = lower(rtrim(replace(trim(${checkout}), '\\', '/'), '/')) LIMIT 1
  `;
  return rows[0]?.folder ?? null;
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
  const where = ["--path-format=absolute", "--show-object-format", "--git-path", "objects"];
  const [format, objects] = (yield* git(repo, ["rev-parse", ...where])).split("\n");
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-landing-" });
  yield* git(folder, ["init", "--quiet", "--template=", `--object-format=${format}`]);
  yield* fs.writeFileString(`${folder}/.git/objects/info/alternates`, `${objects}\n`);
  return folder;
});

/** The folder that all work copies of a repository share, or nothing when Git cannot tell. */
const sharedFolderOf = Effect.fn("LandingCoverage.sharedFolderOf")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const { code, stdout } = yield* execGitRo(folder, args);
  if (code !== 0) return undefined;
  return yield* fs.realPath(stdout.trimEnd()).pipe(Effect.orElseSucceed(() => undefined));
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

/** The paths that each `head base` in this repository touches. */
const pathsOf = Effect.fn("LandingCoverage.pathsOf")(function* (
  folder: string,
  changes: ReadonlyArray<string>,
) {
  const format = ["-r", "--no-renames", "--name-status", "--format=%x00%H %P"];
  const input = `${changes.join("\n")}\n`;
  const listed = yield* git(folder, ["diff-tree", "--stdin", ...format], input);
  return new Map(
    listed.split("\0").map((entry) => {
      const [change = "", paths = ""] = entry.trimEnd().split("\n\n");
      return [change, paths];
    }),
  );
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
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* borrowObjects(input.repo);
  const resolve = (id: string) =>
    git(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`]);
  const main = yield* resolve(input.mainSha);
  const tip = yield* resolve(input.tipSha);

  const here = yield* sharedFolderOf(input.repo);
  const placed = new Map<string, boolean | undefined>();
  /** Undefined when nothing tells. That is never enough for an acceptance, but a refusal counts. */
  const isHere = Effect.fn("LandingCoverage.isHere")(function* (workspace: string | null) {
    if (workspace === null || here === undefined) return undefined;
    if (!placed.has(workspace)) {
      const shared = yield* sharedFolderOf(workspace);
      placed.set(workspace, shared === undefined ? undefined : isSamePath(shared, here));
    }
    return placed.get(workspace);
  });

  let deletedUntil = "";
  for (const { projectRoot, endedAt } of yield* readDeletedReviews())
    if (endedAt > deletedUntil && (yield* isHere(projectRoot)) !== false) deletedUntil = endedAt;

  const readReviews = Effect.fn("LandingCoverage.readReviews")(function* (version: string) {
    const reviews: Array<Review> = [];
    for (const row of yield* readAnswers(version)) {
      const { startedAt, endedAt } = row;
      const brief = readServerReviewBrief(row.brief);
      if (brief?.headSha !== version) continue;
      const given = parseVerdict(row.answer);
      // What was typed to a reviewer later, or a review cut short, can only take an acceptance back.
      if (row.isWhole === 0 && (given === null || given === "ACCEPT")) continue;
      // A work copy that is gone was one of its project's repository, if JeonGu recorded it as such.
      const isThere = yield* fs
        .exists(`${brief.checkout}/.git`)
        .pipe(Effect.orElseSucceed(() => true));
      const isReviewedHere = yield* isHere(
        isThere ? brief.checkout : yield* projectFolderOf(row.projectId, brief.checkout),
      );
      if (isReviewedHere === false || (given === "ACCEPT" && isReviewedHere === undefined))
        continue;
      const isDoubtful = given === "ACCEPT" && startedAt <= deletedUntil;
      const verdict = isDoubtful ? "a deleted review" : (given ?? "no accepted review");
      reviews.push({ base: brief.baseSha, verdict, startedAt, endedAt });
    }
    return reviews;
  });

  const reviewedPaths = yield* Effect.cached(
    Effect.flatMap(readReviewedChanges(), (changes) => pathsOf(folder, changes)),
  );
  // What a commit starts from is added while the loop below runs, and so visited too.
  const needed = new Set([tip]);

  const refused = (reason: Refusal): ReadonlyArray<Way> => [reason];
  const readWays = Effect.fn("LandingCoverage.readWays")(function* (commit: string) {
    if (needed.size > MAX_COMMITS) return refused("too much to check");
    if (yield* isAncestorCommit(folder, commit, main)) return [[]];
    const own = yield* readReviews(commit);
    if (own.length > 0) return [wayOfReviews(own)];

    const format = ["--first-parent", "--no-commit-header", "--format=%T %ct %P"];
    const range = [`--max-count=${MAX_COPY_SEARCH}`, commit, `^${main}`];
    const listed = yield* git(folder, ["rev-list", ...format, ...range]);
    const line = listed.split("\n").map((entry) => entry.split(" "));
    const [tree = "", committedAt, ...parents] = line[0]!;
    // The deleted review may have refused this very commit, unless it ended before there was one.
    if (Number(committedAt) * 1_000 <= Date.parse(deletedUntil)) return refused("a deleted review");
    if (parents.length > 1)
      return parents.length === 2 && (yield* mergesTo(folder, tree, parents))
        ? [parents]
        : refused("not the merge Git makes");

    const starts: Array<string> = [];
    for (const [, , ...from] of line) {
      if (from.length !== 1) break;
      starts.push(...from);
    }
    const paths = yield* pathsOf(
      folder,
      starts.map((start) => `${commit} ${start}`),
    );
    const reviewed = [...(yield* reviewedPaths)];
    const alike = starts.flatMap((start) =>
      reviewed
        .filter(([, touched]) => touched === paths.get(`${commit} ${start}`))
        .map(([change]) => [start, ...change.split(" ")]),
    );
    const ways: Array<Way> = [];
    for (const [start = "", head = "", from = ""] of alike.slice(0, MAX_COPY_SEARCH)) {
      const replay = ["-Xno-renames", `--merge-base=${from}`, start, head];
      if (!(yield* mergesTo(folder, tree, replay))) continue;
      const reviews = yield* readReviews(head);
      ways.push(
        wayOfReviews(
          reviews.map((review) => ({ ...review, base: review.base === from ? start : undefined })),
        ),
      );
    }
    return ways.length > 0 ? ways : refused("no accepted review");
  });

  const waysOf = new Map<string, ReadonlyArray<Way>>();
  for (const commit of needed) {
    const ways = yield* readWays(commit);
    waysOf.set(commit, ways);
    for (const way of ways) if (typeof way !== "string") for (const start of way) needed.add(start);
  }
  return decide(tip, waysOf);
}, Effect.scoped);
