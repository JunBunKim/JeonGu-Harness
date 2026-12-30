// Whether a version may land. Its latest verdict has to be an acceptance, in a review this server set
// up, of work that started from `main` or from another version that may land. A merge of such
// versions that Git makes by itself may land too.
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  execGitRo,
  gitCommonDirOf,
  isAncestorCommit,
  readServerReviewBrief,
} from "../mcp/gitReviewBrief.ts";
import { parseVerdict, type Verdict } from "../orchestration-v2/ProposalGate.ts";
import { isSamePath } from "./reviewTransfer.ts";

/** A landing that depends on more commits than this is refused. */
const MAX_COMMITS = 200;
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

const NONE = "no accepted review" satisfies Refusal;

/** An answer on one version, given at some moment between the two times. */
interface Review {
  readonly base: string;
  readonly verdict: "ACCEPT" | Refusal;
  readonly startedAt: string;
  readonly endedAt: string;
}

/** What a commit starts from, which has to be able to land as well, or why it may not land. */
type Judgement =
  | Refusal
  | { readonly starts: ReadonlyArray<string>; readonly acceptedSince?: string | undefined };

/** Reviews can overlap, so the latest verdict is any that no other review began after. */
function judge(reviews: ReadonlyArray<Review>): Judgement {
  const latest = reviews.filter(
    ({ endedAt }) => !reviews.some(({ startedAt }) => startedAt > endedAt),
  );
  const [first] = latest;
  const isMixed = new Set(latest.map(({ verdict }) => verdict === "ACCEPT")).size > 1;
  // None is latest when the clock was set back and a review seems to have ended before it began.
  if (first === undefined || isMixed) return "verdicts in no clear order";
  if (first.verdict !== "ACCEPT") return first.verdict;
  return {
    starts: latest.map(({ base }) => base),
    acceptedSince: latest.map(({ startedAt }) => startedAt).toSorted()[0],
  };
}

/**
 * Every answer given on one version. There is no limit, because a missed refusal would let it land.
 * Only a call of the server's own tool writes a review brief, into the task that starts a thread.
 * What a client starts is stamped as the user's, and later tasks hold what someone typed.
 */
const readAnswers = Effect.fn("LandingCoverage.readAnswers")(function* (version: string) {
  const sql = yield* SqlClient.SqlClient;
  // CROSS JOIN fixes the order: left to choose, SQLite reads the brief behind every stored task.
  return yield* sql<{
    readonly brief: string;
    readonly answer: string | null;
    readonly isWhole: 0 | 1;
    readonly startedAt: string;
    readonly endedAt: string;
  }>`
    SELECT json_extract(first.payload_json, '$.prompt') AS brief,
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
    WHERE first.origin = 'app_owned' AND json_extract(first.payload_json, '$.createdBy') = 'agent'
      AND instr(json_extract(first.payload_json, '$.prompt'), ${`HEAD_SHA: ${version}`}) > 0
  `;
}, NodeSqliteClient.readOnly);

/**
 * Until when a review may have been deleted, or "". No acceptance that began by then counts, because
 * what is left does not say which version or repository the review was of.
 */
const readDeletedUntil = Effect.fn("LandingCoverage.readDeletedUntil")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Records only go while the asker is marked, and only a finished clean-up can lose that mark.
  const rows = yield* sql<{ readonly until: string | null }>`
    SELECT MAX(COALESCE(asker.deleted_at, reviewer.updated_at)) AS until
    FROM orchestration_v2_projection_threads AS reviewer
    LEFT JOIN orchestration_v2_projection_threads AS asker
      ON asker.thread_id = json_extract(reviewer.payload_json, '$.lineage.parentThreadId')
    LEFT JOIN orchestration_v2_projection_subagents AS first
      ON first.subagent_id = json_extract(reviewer.payload_json, '$.forkedFrom.nodeId')
    WHERE reviewer.thread_id LIKE 'thread:delegated-task:%'
      AND COALESCE(json_extract(reviewer.payload_json, '$.lineage.delegatedRole'), 'review') = 'review'
      AND (asker.deleted_at IS NOT NULL OR first.subagent_id IS NULL)
  `;
  return rows[0]?.until ?? "";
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

/** Whether Git merges these two into exactly this tree, which names every byte, path and mode. */
const mergesTo = Effect.fn("LandingCoverage.mergesTo")(function* (
  folder: string,
  tree: string,
  parents: ReadonlyArray<string>,
) {
  const args = ["merge-tree", "--write-tree", ...parents];
  const { code, stdout, stderr } = yield* execGitRo(folder, args);
  // A conflict also exits with 1, but only after it names a tree.
  if (code === 0 || (code === 1 && stdout !== "")) return code === 0 && stdout.trimEnd() === tree;
  return yield* new LandingGitError({ command: "merge-tree", exitCode: code, cause: stderr });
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

  const here = (yield* gitCommonDirOf(input.repo)) ?? "";
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  const readReviews = Effect.fn("LandingCoverage.readReviews")(function* (version: string) {
    const reviews: Array<Review> = [];
    for (const row of yield* readAnswers(version)) {
      const { startedAt, endedAt } = row;
      const brief = readServerReviewBrief(row.brief);
      if (brief?.headSha !== version) continue;
      const given = parseVerdict(row.answer);
      // What was typed to a reviewer later, or a review cut short, can only take an acceptance back.
      if (row.isWhole === 0 && (given === null || given === "ACCEPT")) continue;
      // The server names the repository. An older brief does not, so Git has to say while it can.
      const repository =
        brief.gitCommonDir ??
        ((yield* exists(`${brief.checkout}/.git`)) ? yield* gitCommonDirOf(brief.checkout) : null);
      const isReviewedHere = repository !== null && isSamePath(repository, here);
      if (given === "ACCEPT" && !isReviewedHere) continue;
      // A refusal counts unless it is known to be of another repository, which then still exists.
      if (!isReviewedHere && repository !== null && (yield* exists(repository))) continue;
      const verdict = given ?? NONE;
      reviews.push({ base: brief.baseSha, verdict, startedAt, endedAt });
    }
    return reviews;
  });

  const judgeCommit = Effect.fn("LandingCoverage.judgeCommit")(function* (commit: string) {
    if (yield* isAncestorCommit(folder, commit, main)) return { starts: [] };
    const reviews = yield* readReviews(commit);
    if (reviews.length > 0) {
      const judged = judge(reviews);
      if (typeof judged === "string") return judged;
      // Only an earlier commit is a start, or two reviews could each rest on the other.
      const range = ["--max-count=1", ...judged.starts, `^${commit}^@`];
      return (yield* git(folder, ["rev-list", ...range])) === "" ? judged : NONE;
    }
    const format = ["--max-count=1", "--no-commit-header", "--format=%T %P"];
    const listed = yield* git(folder, ["rev-list", ...format, commit]);
    const [tree = "", ...parents] = listed.split(" ");
    if (parents.length < 2) return NONE;
    const isClean = parents.length === 2 && (yield* mergesTo(folder, tree, parents));
    return isClean ? { starts: parents } : ("not the merge Git makes" as const);
  });

  const blockers: Array<LandingBlocker> = [];
  const accepted = new Map<string, string>();
  // What a commit starts from is added while the loop runs, and so visited too.
  const needed = new Set([tip]);
  for (const commit of needed) {
    const judged: Judgement =
      needed.size > MAX_COMMITS ? "too much to check" : yield* judgeCommit(commit);
    if (typeof judged === "string") blockers.push({ commit, reason: judged });
    else {
      if (judged.acceptedSince !== undefined) accepted.set(commit, judged.acceptedSince);
      for (const start of judged.starts) needed.add(start);
    }
  }
  // Read after every verdict, so a refusal that was deleted before its version was read shows here.
  const deletedUntil = yield* readDeletedUntil();
  for (const [commit, since] of accepted)
    if (since <= deletedUntil) blockers.push({ commit, reason: "a deleted review" });
  return blockers;
}, Effect.scoped);
