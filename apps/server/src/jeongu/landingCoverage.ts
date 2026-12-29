// Whether a version may land. Its latest verdict has to be an acceptance, in a review this server set
// up, of work that started from `main` or from another version that may land. An exact copy of an
// accepted change and a merge Git makes by itself count too, if what they start from may land.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { execGitRo, isAncestorCommit, readServerReviewBrief } from "../mcp/gitReviewBrief.ts";
import { parseVerdict, type Verdict } from "../orchestration-v2/ProposalGate.ts";
import { isSamePath } from "./reviewTransfer.ts";

/** A landing that depends on more commits than this is refused. */
const MAX_COMMITS = 200;
/** A copy of a change is looked for in this many commits, and compared with this many reviews. */
const MAX_COPIED_COMMITS = 50;
const MAX_COMPARED_REVIEWS = 50;
/** With more Git reviews than this on record, nothing that depends on one may land. */
const MAX_REVIEWS = 50_000;
const REVIEWS_PER_DIFF = 2_000;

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

/** What the server asked one reviewer to read, and where. */
interface Brief {
  readonly child: string;
  readonly projectId: string;
  readonly projectRoot: string | null;
  readonly checkout: string;
  readonly base: string;
  readonly head: string;
}

/** An answer on one version, given at some moment between the two times. */
interface Review {
  /** What the reviewed change starts from. For a copy, where it starts there, if it is all there. */
  readonly base: string | undefined;
  readonly verdict: "ACCEPT" | Refusal;
  readonly startedAt: string;
  readonly endedAt: string;
}

type CommitFacts =
  | { readonly kind: "on main" }
  | { readonly kind: "refused"; readonly reason: Refusal }
  | { readonly kind: "merge"; readonly parents: ReadonlyArray<string>; readonly isClean: boolean }
  /** Every review of this version, or of each version whose change this commit is a copy of. */
  | { readonly kind: "change"; readonly reviewed: ReadonlyArray<ReadonlyArray<Review>> };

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

function waysToLand(commit: CommitFacts): ReadonlyArray<Way> {
  switch (commit.kind) {
    case "on main":
      return [[]];
    case "refused":
      return [commit.reason];
    case "merge":
      return [commit.isClean ? commit.parents : "not the merge Git makes"];
    case "change":
      return commit.reviewed.length === 0
        ? ["no accepted review"]
        : commit.reviewed.map(wayOfReviews);
  }
}

/** What keeps `tip` from landing by the way with the least in it. Empty when one way is open. */
function decide(
  tip: string,
  facts: ReadonlyMap<string, CommitFacts>,
): ReadonlyArray<LandingBlocker> {
  const decided = new Map<string, ReadonlyArray<LandingBlocker>>();
  const visit = (commit: string): ReadonlyArray<LandingBlocker> => {
    const before = decided.get(commit);
    if (before !== undefined) return before;
    // A commit that came back to itself would be in its own way.
    decided.set(commit, [{ commit, reason: "no accepted review" }]);
    const ways = waysToLand(facts.get(commit)!).map((way) =>
      typeof way === "string" ? [{ commit, reason: way }] : [...new Set(way.flatMap(visit))],
    );
    const least = ways.toSorted((left, right) => left.length - right.length)[0]!;
    decided.set(commit, least);
    return least;
  };
  return visit(tip);
}

const readBriefs = Effect.fn("LandingCoverage.readBriefs")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only the header is read. The task that started a thread holds it. Later ones hold what someone typed.
  const rows = yield* sql<Omit<Brief, "checkout" | "base" | "head"> & { readonly header: string }>`
    WITH task AS MATERIALIZED (
      SELECT subagent_id, child_thread_id, json_extract(payload_json, '$.prompt') AS prompt
      FROM orchestration_v2_projection_subagents
      WHERE origin = 'app_owned' AND json_extract(payload_json, '$.prompt')
        LIKE '%BRIEF_SOURCE: server-assembled%HEAD_SHA: %'
      LIMIT ${MAX_REVIEWS + 1}
    ), opened AS (SELECT *, instr(prompt, 'BRIEF_SOURCE: ') AS opens FROM task)
    SELECT child.thread_id AS child, child.project_id AS projectId,
      project.workspace_root AS projectRoot, substr(prompt, 1,
        opens + instr(substr(prompt, opens), char(10) || char(10))) AS header
    FROM opened
    JOIN orchestration_v2_projection_threads AS child ON child.thread_id = opened.child_thread_id
      AND json_extract(child.payload_json, '$.forkedFrom.nodeId') = opened.subagent_id
    LEFT JOIN projection_projects AS project ON project.project_id = child.project_id
  `;
  if (rows.length > MAX_REVIEWS) return undefined;
  return rows.flatMap(({ header, ...row }): Array<Brief> => {
    const range = readServerReviewBrief(header);
    if (range === undefined) return [];
    return [{ ...row, checkout: range.checkout, base: range.baseSha, head: range.headSha }];
  });
}, NodeSqliteClient.readOnly);

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const readAnswers = Effect.fn("LandingCoverage.readAnswers")(function* (
  children: ReadonlyArray<string>,
  since: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly child: string;
    readonly answer: string | null;
    readonly isFirst: 0 | 1;
    readonly isFinished: 0 | 1;
    readonly startedAt: string;
    readonly endedAt: string;
  }>`
    SELECT child.thread_id AS child, json_extract(task.payload_json, '$.result') AS answer,
      task.subagent_id = json_extract(child.payload_json, '$.forkedFrom.nodeId') AS isFirst,
      task.status = 'completed' AND child.deleted_at IS NULL
        AND COALESCE(json_extract(task.payload_json, '$.outstandingWork.state'), 'completed')
          = 'completed' AS isFinished,
      COALESCE(task.started_at, '') AS startedAt, COALESCE(task.completed_at, '9') AS endedAt
    FROM orchestration_v2_projection_subagents AS task
    JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
    WHERE task.origin = 'app_owned' AND COALESCE(task.completed_at, '9') >= ${since}
      AND task.child_thread_id IN (SELECT value FROM json_each(${encodeIds(children)}))
  `;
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

/** Whether JeonGu gave a thread of this project that folder to work in. */
const isRecordedWorkCopy = Effect.fn("LandingCoverage.isRecordedWorkCopy")(function* (
  projectId: string,
  folder: string,
) {
  const sql = yield* SqlClient.SqlClient;
  // Matches orchestration_v2_projection_threads_worktree_path_key_idx.
  const rows = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}
      AND CASE WHEN json_valid(payload_json)
        THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
      END = lower(rtrim(replace(trim(${folder}), '\\', '/'), '/')) LIMIT 1
  `;
  return rows.length > 0;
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

/** The paths each range touches, or nothing for a range whose commits are not in this repository. */
const pathsOf = Effect.fn("LandingCoverage.pathsOf")(function* (
  folder: string,
  ranges: ReadonlyArray<Pick<Brief, "base" | "head">>,
) {
  const names = ranges.map(({ base, head }) => `${head} ${base}`);
  const format = ["-r", "--no-renames", "--name-status", "--format=%x00%H %P"];
  const found = new Map<string, string>();
  for (const some of Arr.chunksOf(names, REVIEWS_PER_DIFF)) {
    const listed = yield* git(folder, ["diff-tree", "--stdin", ...format], `${some.join("\n")}\n`);
    for (const entry of listed.split("\0")) {
      const [name = "", paths = ""] = entry.trimEnd().split("\n\n");
      found.set(name, paths);
    }
  }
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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* borrowObjects(input.repo);
  const resolve = (id: string) =>
    git(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`]);
  const main = yield* resolve(input.mainSha);
  const tip = yield* resolve(input.tipSha);

  const here = yield* sharedFolderOf(input.repo);
  const sharedFolders = new Map<string | null, string | undefined>([[null, undefined]]);
  /** Undefined when nothing tells. That is never enough for an acceptance, but a refusal counts. */
  const isHere = Effect.fn("LandingCoverage.isHere")(function* (workspace: string | null) {
    if (workspace !== null && !sharedFolders.has(workspace))
      sharedFolders.set(workspace, yield* sharedFolderOf(workspace));
    const shared = sharedFolders.get(workspace);
    return shared === undefined || here === undefined ? undefined : isSamePath(shared, here);
  });
  const isReviewedHere = Effect.fn("LandingCoverage.isReviewedHere")(function* (brief: Brief) {
    const { checkout, projectId, projectRoot } = brief;
    // A work copy that is gone was one of its project's repository, if JeonGu recorded it as such.
    const isThere = yield* fs
      .exists(path.join(checkout, ".git"))
      .pipe(Effect.orElseSucceed(() => true));
    if (isThere) return yield* isHere(checkout);
    return (yield* isRecordedWorkCopy(projectId, checkout))
      ? yield* isHere(projectRoot)
      : undefined;
  });

  let deletedUntil = "";
  for (const { projectRoot, endedAt } of yield* readDeletedReviews())
    if (endedAt > deletedUntil && (yield* isHere(projectRoot)) !== false) deletedUntil = endedAt;

  const readReviews = Effect.fn("LandingCoverage.readReviews")(function* (
    asked: ReadonlyArray<Brief>,
    baseOf: (brief: Brief) => string | undefined,
    since = "",
  ) {
    const reviews: Array<Review> = [];
    if (asked.length === 0) return reviews;
    const byChild = new Map(asked.map((brief) => [brief.child, brief]));
    for (const row of yield* readAnswers([...byChild.keys()], since)) {
      const { answer, startedAt, endedAt } = row;
      const brief = byChild.get(row.child)!;
      const isWhole = row.isFirst === 1 && row.isFinished === 1;
      const given = parseVerdict(answer);
      // What was typed to a reviewer later, or a review cut short, can only take an acceptance back.
      if (!isWhole && (given === null || given === "ACCEPT")) continue;
      const reviewedHere = yield* isReviewedHere(brief);
      if (reviewedHere === false || (given === "ACCEPT" && reviewedHere === undefined)) continue;
      const isDoubtful = given === "ACCEPT" && startedAt <= deletedUntil;
      const verdict = isDoubtful ? "a deleted review" : (given ?? "no accepted review");
      reviews.push({ base: baseOf(brief), verdict, startedAt, endedAt });
    }
    return reviews;
  });

  const briefs = yield* readBriefs();
  const reviewedPaths = yield* Effect.cached(pathsOf(folder, briefs ?? []));
  // What a commit starts from is added while the loop below runs, and so visited too.
  const needed = new Set([tip]);

  const readCommit = Effect.fn("LandingCoverage.readCommit")(function* (commit: string) {
    const tooMuch = { kind: "refused", reason: "too much to check" } as const;
    if (needed.size > MAX_COMMITS) return tooMuch;
    if (yield* isAncestorCommit(folder, commit, main)) return { kind: "on main" } as const;
    if (briefs === undefined) return tooMuch;
    const own = yield* readReviews(
      briefs.filter(({ head }) => head === commit),
      ({ base }) => base,
    );
    if (own.length > 0) return { kind: "change", reviewed: [own] } as const;

    const format = ["--first-parent", "--no-commit-header", "--format=%T %ct %P"];
    const range = [`--max-count=${MAX_COPIED_COMMITS}`, commit, `^${main}`];
    const listed = yield* git(folder, ["rev-list", ...format, ...range]);
    const line = listed.split("\n").map((entry) => entry.split(" "));
    const [tree = "", committedAt, ...parents] = line[0]!;
    // The deleted review may have been of this very commit, unless it ended before there was one.
    if (Number(committedAt) * 1_000 <= Date.parse(deletedUntil))
      return { kind: "refused", reason: "a deleted review" } as const;
    if (parents.length > 1) {
      const isClean = parents.length === 2 && (yield* mergesTo(folder, tree, parents));
      return { kind: "merge", parents, isClean } as const;
    }

    const starts: Array<string> = [];
    for (const [, , ...from] of line) {
      if (from.length !== 1) break;
      starts.push(...from);
    }
    const paths = yield* pathsOf(
      folder,
      starts.map((start) => ({ base: start, head: commit })),
    );
    const known = yield* reviewedPaths;
    const similar = starts.flatMap((start, index) =>
      briefs
        .filter((_, brief) => paths[index] !== "" && known[brief] === paths[index])
        .map((brief) => ({ start, brief })),
    );
    if (similar.length > MAX_COMPARED_REVIEWS) return tooMuch;
    const copied = yield* Effect.filter(
      similar,
      ({ start, brief: { base, head } }) =>
        mergesTo(folder, tree, ["-Xno-renames", `--merge-base=${base}`, start, head]),
      { concurrency: 4 },
    );
    const reviewed: Array<ReadonlyArray<Review>> = [];
    for (const [start, found] of Map.groupBy(copied, (copy) => copy.start)) {
      const heads = new Set(found.map(({ brief }) => brief.head));
      const whole = new Set(found.map(({ brief }) => brief));
      const reviews = yield* readReviews(
        briefs.filter(({ head }) => heads.has(head)),
        (brief) => (whole.has(brief) ? start : undefined),
      );
      const accepted = reviews.filter(({ verdict }) => verdict === "ACCEPT");
      const since = accepted.map(({ startedAt }) => startedAt).toSorted()[0];
      // A change refused since then may have been this one, if Git no longer has its commits.
      const lost =
        since === undefined
          ? []
          : yield* readReviews(
              briefs.filter((_, brief) => known[brief] === ""),
              () => undefined,
              since,
            );
      reviewed.push([...reviews, ...lost.filter(({ verdict }) => verdict !== "ACCEPT")]);
    }
    return { kind: "change", reviewed } as const;
  });

  const facts = new Map<string, CommitFacts>();
  for (const commit of needed) {
    const read = yield* readCommit(commit);
    facts.set(commit, read);
    for (const way of waysToLand(read))
      if (typeof way !== "string") for (const start of way) needed.add(start);
  }
  return decide(tip, facts);
}, Effect.scoped);
