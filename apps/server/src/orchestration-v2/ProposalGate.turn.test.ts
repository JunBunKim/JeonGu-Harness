// Turn-level review status for Question Dialogs (finish line Item 2), read from T3's real,
// migrated schema: only delegated children started on this turn with a `PROPOSAL_SHA256:` brief
// count, and nothing the agent writes elsewhere can raise the status.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { localTaskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as ProposalGate from "./ProposalGate.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const at = (minute: number) => `2026-12-10T18:${String(minute).padStart(2, "0")}:00.000Z`;

/** Inserts a row, giving every other NOT NULL column without a default a placeholder. */
const insert = (table: string, values: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = yield* sql<{
      readonly name: string;
      readonly type: string;
      readonly notnull: number;
      readonly dflt_value: unknown;
    }>`SELECT name, type, "notnull", dflt_value FROM pragma_table_info(${table})`;
    const row: Record<string, unknown> = {};
    for (const column of columns) {
      if (column.name in values) {
        const value = values[column.name];
        row[column.name] =
          typeof value === "object" && value !== null ? JSON.stringify(value) : value;
      } else if (column.notnull === 1 && column.dflt_value === null) {
        row[column.name] = /INT/i.test(column.type) ? 0 : "x";
      }
    }
    const names = Object.keys(row);
    yield* sql.unsafe(
      `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
      names.map((name) => row[name]),
    );
  });

const thread = (id: string, payload: Record<string, unknown>) =>
  insert("orchestration_v2_projection_threads", {
    thread_id: id,
    project_id: "t3-setup",
    created_at: payload.createdAt ?? at(0),
    updated_at: payload.createdAt ?? at(0),
    payload_json: payload,
  });

const run = (
  id: string,
  threadId: string,
  ordinal: number,
  status: string,
  model: string,
  instance: string,
  requestedAt: string,
  extra: Record<string, unknown> = {},
) =>
  insert("orchestration_v2_projection_runs", {
    run_id: id,
    thread_id: threadId,
    ordinal,
    status,
    requested_at: requestedAt,
    payload_json: {
      providerInstanceId: instance,
      requestedAt,
      modelSelection: { model },
      ...extra,
    },
  });

const message = (
  id: string,
  threadId: string,
  runId: string | null,
  role: "user" | "assistant",
  createdAt: string,
  payload: Record<string, unknown>,
) =>
  insert("orchestration_v2_projection_messages", {
    message_id: id,
    thread_id: threadId,
    run_id: runId,
    role,
    streaming: 0,
    created_at: createdAt,
    updated_at: createdAt,
    payload_json: payload,
  });

const PARENT = "parent";

/** A parent on Claude whose owner typed at minute 5. */
const parent = Effect.gen(function* () {
  yield* thread(PARENT, { createdAt: at(0), title: "Parent" });
  yield* run("parent-run", PARENT, 1, "running", "claude-opus-5-5", "claudeAgent_2", at(0));
  yield* message("owner-1", PARENT, "parent-run", "user", at(5), {
    text: "please propose",
    createdBy: "user",
    creationSource: "web",
  });
});

interface ChildSpec {
  readonly id: string;
  readonly created: number;
  readonly brief: string;
  readonly model?: string;
  readonly instance?: string;
  readonly status?: string;
  readonly reply?: string;
  readonly parentId?: string;
  /** The parent's records of the tasks it gave this child, oldest first; times are minutes. */
  readonly tasks?: ReadonlyArray<{
    readonly status: string;
    readonly work?: string;
    readonly started?: number;
    readonly ended?: number;
  }>;
}

const child = (spec: ChildSpec) =>
  Effect.gen(function* () {
    const tid = `thread:delegated-task:${spec.id}`;
    yield* thread(tid, {
      createdAt: at(spec.created),
      title: spec.id,
      lineage: { parentThreadId: spec.parentId ?? PARENT, relationshipToParent: "subagent" },
    });
    yield* run(
      `${spec.id}-run`,
      tid,
      1,
      spec.status ?? "completed",
      spec.model ?? "gemini-4-neon",
      spec.instance ?? "antigravity_jk10",
      at(spec.created),
    );
    yield* message(`${spec.id}-brief`, tid, `${spec.id}-run`, "user", at(spec.created), {
      text: spec.brief,
      createdBy: "agent",
      creationSource: "mcp",
    });
    if (spec.reply !== undefined) {
      yield* message(`${spec.id}-reply`, tid, `${spec.id}-run`, "assistant", at(spec.created + 1), {
        text: spec.reply,
      });
    }
    for (const [index, task] of (spec.tasks ?? []).entries()) {
      yield* insert("orchestration_v2_projection_subagents", {
        subagent_id: `${spec.id}-task-${index}`,
        thread_id: spec.parentId ?? PARENT,
        child_thread_id: tid,
        origin: "app_owned",
        status: task.status,
        started_at: at(task.started ?? spec.created),
        completed_at: task.ended === undefined ? null : at(task.ended),
        payload_json:
          task.work === undefined ? {} : { outstandingWork: { state: task.work, items: [] } },
      });
    }
    return tid;
  });

const status = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* ProposalGate.turnReviewStatus(sql, PARENT);
});

const brief = (hash: string) => `PROPOSAL_SHA256: ${hash}\nPROPOSAL_PATH: C:/x.md\nReview it.`;

const serverBrief = (header: string, body = "Review it.") =>
  `Act as the review sub-agent for this task.\n\nBRIEF_SOURCE: server-assembled\n${header}\n\n${body}`;

/** A later run in a review child: its prompt, its reply, and what linked it to an earlier run. */
const laterRun = (
  tid: string,
  ordinal: number,
  text: string,
  reply: string,
  extra: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const id = `${tid}-run-${ordinal}`;
    const minute = 20 + ordinal * 2;
    yield* run(id, tid, ordinal, "completed", "gemini-4-neon", "antigravity_jk10", at(minute), {
      activeAttemptId: `${id}-attempt`,
      ...extra,
    });
    yield* message(`${id}-user`, tid, id, "user", at(minute), { text });
    yield* message(`${id}-reply`, tid, id, "assistant", at(minute + 1), { text: reply });
  });

const scenario = <E>(setup: Effect.Effect<unknown, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* parent;
    yield* setup;
    return yield* status;
  }).pipe(Effect.provide(Sqlite.layerMemory));

describe("sqlReviewLookup", () => {
  it.effect("reads only the draft's lineage, with each review's whole brief, off the writer", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((digit) => digit.repeat(64));
      const hashLine = (hash: string | undefined) => `PROPOSAL_SHA256: ${hash}`;
      const first = `${hashLine(a)}\nPROPOSAL_PATH: C:/x.md`;
      yield* parent;
      // One review thread was given two hashes, with an unhashed follow-up between them.
      const reused = yield* child({ id: "reused", created: 10, brief: first });
      yield* message("reused-3", reused, "reused-run", "user", at(14), { text: hashLine(b) });
      yield* message("reused-2", reused, "reused-run", "user", at(12), { text: "Look again." });
      const next = yield* child({
        id: "next",
        created: 16,
        brief: `${hashLine(c)}\nPRIOR_${hashLine(b)}`,
        reply: "VERDICT: ACCEPT",
      });
      // A child that never ran is no review, so it links nothing either.
      const neverRan = "thread:delegated-task:never-ran";
      yield* thread(neverRan, { createdAt: at(17), lineage: { parentThreadId: PARENT } });
      yield* message("never-ran-brief", neverRan, null, "user", at(17), {
        text: `${hashLine(c)}\nPRIOR_${hashLine(d)}`,
      });
      yield* child({ id: "beyond-it", created: 18, brief: hashLine(d) });

      const { queries, trace } = traceSqlRouting();
      const lookup = (sha256: string, path?: string) =>
        trace(
          ProposalGate.sqlReviewLookup(sql)({
            sha256,
            canonPath: ProposalGate.canonicalPathKey(path),
          }),
        ).pipe(
          Effect.map((records) => records.map((record) => [record.threadId, record.userText])),
        );
      const lineage = [
        [next, `${hashLine(c)}\nPRIOR_${hashLine(b)}`],
        [reused, `${first}\nLook again.\n${hashLine(b)}`],
      ];
      assert.deepStrictEqual(yield* lookup(c!), lineage);
      const alone = queries.length;
      for (const id of ["old-1", "old-2", "old-3"]) {
        yield* child({ id, created: 5, brief: `${hashLine(e)}\nPROPOSAL_PATH: C:/old.md` });
      }
      assert.deepStrictEqual(yield* lookup(c!), lineage);
      assert.strictEqual(queries.length, alone * 2, "unrelated reviews add no reads");
      // No review names this revision yet; its path finds the ones before it.
      assert.deepStrictEqual(yield* lookup("f".repeat(64), "C:/x.md"), lineage);
      assert.deepStrictEqual(yield* lookup("f".repeat(64), "C:/new.md"), []);
      yield* trace(ProposalGate.turnReviewStatus(sql, PARENT));
      assert.deepStrictEqual([...new Set(queries.map((query) => query.connection))], ["reader"]);
    }).pipe(Effect.provide(layerReaderDatabase)),
  );
});

describe("turnReviewStatus", () => {
  it.effect("2a: no review child this turn shows none", () =>
    Effect.gen(function* () {
      const result = yield* scenario(Effect.void);
      assert.deepStrictEqual(result, { state: "none", families: [], reviewThreadIds: [] });
    }),
  );

  it.effect("2b: cross-family work without a hash-bound brief does not count", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        child({ id: "work", created: 10, brief: "Summarize the logs.", reply: "VERDICT: ACCEPT" }),
      );
      assert.strictEqual(result.state, "none");
    }),
  );

  it.effect("2c: accepted cross-family review names its family and thread", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        child({ id: "rev", created: 10, brief: brief(HASH_A), reply: "Fine.\nVERDICT: ACCEPT" }),
      );
      assert.deepStrictEqual(result, {
        state: "accepted",
        families: ["gemini"],
        reviewThreadIds: ["thread:delegated-task:rev"],
      });
    }),
  );

  it.effect.each([
    ["running", { status: "running" }, "running"],
    ["changes", { reply: "**VERDICT: ACCEPT WITH CHANGES**" }, "changes_pending"],
    ["rejected", { reply: "VERDICT: REJECT" }, "rejected"],
    ["crashed", { status: "failed" }, "missing_verdict"],
    ["cancelled", { status: "cancelled" }, "missing_verdict"],
    ["no verdict line", { reply: "I accept this." }, "missing_verdict"],
    [
      "accepted with its child work still open",
      { reply: "VERDICT: ACCEPT", tasks: [{ status: "waiting", work: "pending" }] },
      "running",
    ],
    [
      "accepted before its child work failed",
      { reply: "VERDICT: ACCEPT", tasks: [{ status: "failed", work: "failed", ended: 20 }] },
      "missing_verdict",
    ],
    [
      "accepted, then cancelled with its child work open",
      {
        reply: "VERDICT: ACCEPT",
        tasks: [{ status: "interrupted", work: "cancelled", ended: 20 }],
      },
      "missing_verdict",
    ],
    [
      "accepted, then cancelled before that answer was recorded",
      { reply: "VERDICT: ACCEPT", tasks: [{ status: "interrupted", ended: 20 }] },
      "missing_verdict",
    ],
    [
      "accepted again after its child work failed",
      {
        reply: "VERDICT: ACCEPT",
        tasks: [
          { status: "failed", work: "failed", ended: 20 },
          { status: "completed", started: 21, ended: 22 },
        ],
      },
      "accepted",
    ],
    [
      "accepted by a follow-up that began before the child work failed",
      {
        reply: "VERDICT: ACCEPT",
        tasks: [
          { status: "failed", work: "failed", ended: 20 },
          { status: "completed", started: 15, ended: 16 },
        ],
      },
      "missing_verdict",
    ],
    [
      "accepted and its child work ended",
      { reply: "VERDICT: ACCEPT", tasks: [{ status: "completed", work: "completed", ended: 20 }] },
      "accepted",
    ],
    [
      "rejected with its child work still open",
      { reply: "VERDICT: REJECT", tasks: [{ status: "waiting", work: "pending" }] },
      "rejected",
    ],
    [
      "same family only",
      { model: "claude-fable-5-2", instance: "claudeAgent_2", reply: "VERDICT: ACCEPT" },
      "same_family_only",
    ],
    [
      "Antigravity third-party Claude is Claude",
      { model: "claude-sonnet-5-5", instance: "antigravity_jk10", reply: "VERDICT: ACCEPT" },
      "same_family_only",
    ],
  ] as const)("2c: %s", ([, spec, expected]) =>
    Effect.gen(function* () {
      const result = yield* scenario(
        child({ id: "rev", created: 10, brief: brief(HASH_A), ...spec }),
      );
      assert.strictEqual(result.state, expected);
      assert.deepStrictEqual(result.reviewThreadIds, ["thread:delegated-task:rev"]);
    }),
  );

  it.effect("2c: an accept with a running sibling review is still running", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({ id: "ok", created: 10, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" }),
          child({
            id: "busy",
            created: 11,
            brief: brief(HASH_B),
            model: "gpt-6.2-astra",
            instance: "codex",
            status: "running",
          }),
        ]),
      );
      assert.strictEqual(result.state, "running");
      assert.deepStrictEqual(result.reviewThreadIds, ["thread:delegated-task:busy"]);
    }),
  );

  it.effect("2d: an accepted review from an earlier turn does not carry over", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        child({ id: "old", created: 3, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" }),
      );
      assert.strictEqual(result.state, "none");
    }),
  );

  it.effect("2d: a newer owner message starts a new turn", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.gen(function* () {
          yield* child({ id: "rev", created: 10, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" });
          yield* message("owner-2", PARENT, "parent-run", "user", at(20), {
            text: "next",
            createdBy: "user",
            creationSource: "mobile",
          });
        }),
      );
      assert.strictEqual(result.state, "none");
    }),
  );

  it.effect("2d: child results, agent and scheduled messages do not move the turn", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.gen(function* () {
          yield* child({ id: "rev", created: 10, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" });
          yield* message("result", PARENT, "parent-run", "user", at(15), {
            text: "[T3 Code: delegated task finished]",
            createdBy: "agent",
            creationSource: "server",
          });
          yield* message("agent-sent", PARENT, "parent-run", "user", at(16), {
            text: "hi",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: "other",
          });
          yield* message("scheduled", PARENT, "parent-run", "user", at(17), {
            text: "daily",
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: "task-1",
          });
        }),
      );
      assert.strictEqual(result.state, "accepted");
    }),
  );

  it.effect("2e: another thread's accepted review of a hash does not count here", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.gen(function* () {
          yield* thread("other-parent", { createdAt: at(0), title: "Other" });
          yield* child({
            id: "foreign",
            created: 10,
            brief: brief(HASH_A),
            reply: "VERDICT: ACCEPT",
            parentId: "other-parent",
          });
        }),
      );
      assert.strictEqual(result.state, "none");
    }),
  );

  it.effect("1b: an unreadable database is unavailable, never accepted", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.gen(function* () {
          yield* child({ id: "rev", created: 10, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_v2_projection_runs RENAME TO runs_gone`;
        }),
      );
      assert.deepStrictEqual(result, { state: "unavailable", families: [], reviewThreadIds: [] });
    }),
  );

  it.effect("a fresh review replaces an accept whose child work failed", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({
            id: "lost",
            created: 10,
            brief: brief(HASH_A),
            reply: "VERDICT: ACCEPT",
            tasks: [{ status: "failed", work: "failed", ended: 11 }],
          }),
          child({ id: "fresh", created: 12, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" }),
        ]),
      );
      assert.strictEqual(result.state, "accepted");
      assert.deepStrictEqual(result.reviewThreadIds, ["thread:delegated-task:fresh"]);
    }),
  );

  it.effect("failed A -> strictly later cross-family accepted A resolves to accepted", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({ id: "fail-a", created: 10, brief: brief(HASH_A), status: "failed" }),
          child({
            id: "ok-a",
            created: 12,
            brief: brief(HASH_A),
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: ACCEPT",
          }),
        ]),
      );
      assert.deepStrictEqual(result, {
        state: "accepted",
        families: ["codex"],
        reviewThreadIds: ["thread:delegated-task:ok-a"],
      });
    }),
  );

  it.effect("failed A -> strictly later cross-family accepted B stays missing_verdict", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({ id: "fail-a", created: 10, brief: brief(HASH_A), status: "failed" }),
          child({
            id: "ok-b",
            created: 12,
            brief: brief(HASH_B),
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: ACCEPT",
          }),
        ]),
      );
      assert.deepStrictEqual(result, {
        state: "missing_verdict",
        families: [],
        reviewThreadIds: ["thread:delegated-task:fail-a"],
      });
    }),
  );

  it.effect("aborted run carrying VERDICT: REJECT is not superseded by later accept on A", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({
            id: "fail-verdict-a",
            created: 10,
            brief: brief(HASH_A),
            status: "failed",
            reply: "VERDICT: REJECT",
          }),
          child({
            id: "ok-a",
            created: 12,
            brief: brief(HASH_A),
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: ACCEPT",
          }),
        ]),
      );
      assert.deepStrictEqual(result, {
        state: "missing_verdict",
        families: [],
        reviewThreadIds: ["thread:delegated-task:fail-verdict-a"],
      });
    }),
  );

  it.effect("completed verdictless run on A is not superseded by later accept on A", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({
            id: "done-noverdict-a",
            created: 10,
            brief: brief(HASH_A),
            status: "completed",
            reply: "Looks fine overall.",
          }),
          child({
            id: "ok-a",
            created: 12,
            brief: brief(HASH_A),
            model: "gpt-6.2-astra",
            instance: "codex",
            reply: "VERDICT: ACCEPT",
          }),
        ]),
      );
      assert.deepStrictEqual(result, {
        state: "missing_verdict",
        families: [],
        reviewThreadIds: ["thread:delegated-task:done-noverdict-a"],
      });
    }),
  );

  it("unhashed records in turnStatusFromRecords never supersede each other", () => {
    const parentRun: ProposalGate.ReviewRun = {
      runId: "parent-run",
      provider: "claudeAgent",
      providerInstanceId: "claudeAgent_2",
      model: "claude-opus-5-5",
      requestedAt: at(0),
      completedAt: null,
    };
    const failedUnhashed: ProposalGate.ReviewRecord = {
      threadId: "thread:delegated-task:u-fail",
      projectId: "t3-setup",
      title: "u-fail",
      createdAt: at(10),
      parentThreadId: PARENT,
      parentRun,
      runId: "u-fail-run",
      status: "failed",
      provider: "antigravity_jk10",
      providerInstanceId: "antigravity_jk10",
      model: "gemini-4-neon",
      requestedAt: at(10),
      completedAt: null,
      assistantText: "",
    };
    const acceptedUnhashed: ProposalGate.ReviewRecord = {
      threadId: "thread:delegated-task:u-ok",
      projectId: "t3-setup",
      title: "u-ok",
      createdAt: at(12),
      parentThreadId: PARENT,
      parentRun,
      runId: "u-ok-run",
      status: "completed",
      provider: "codex",
      providerInstanceId: "codex",
      model: "gpt-6.2-astra",
      requestedAt: at(12),
      completedAt: at(13),
      assistantText: "VERDICT: ACCEPT",
    };
    const res = ProposalGate.turnStatusFromRecords([failedUnhashed, acceptedUnhashed]);
    assert.deepStrictEqual(res, {
      state: "missing_verdict",
      families: [],
      reviewThreadIds: ["thread:delegated-task:u-fail"],
    });
  });

  it.effect.each([
    ["same-family running", { status: "running" }, "running"],
    ["same-family failed (missing verdict)", { status: "failed" }, "missing_verdict"],
    ["same-family completed without verdict", { reply: "Looks ok." }, "missing_verdict"],
    ["same-family rejected", { reply: "VERDICT: REJECT" }, "rejected"],
    ["same-family changes", { reply: "VERDICT: ACCEPT WITH CHANGES" }, "changes_pending"],
    [
      "same-family accepted stays same_family_only",
      { reply: "VERDICT: ACCEPT" },
      "same_family_only",
    ],
  ] as const)("turn precedence: %s", ([, spec, expected]) =>
    Effect.gen(function* () {
      const result = yield* scenario(
        child({
          id: "sf",
          created: 10,
          brief: brief(HASH_A),
          model: "claude-fable-5-2",
          instance: "claudeAgent_2",
          ...spec,
        }),
      );
      assert.strictEqual(result.state, expected);
      assert.deepStrictEqual(result.reviewThreadIds, ["thread:delegated-task:sf"]);
    }),
  );

  it("familyOf and parseVerdict enforce family attribution and strict final VERDICT lines", () => {
    for (const [p, i, m, want] of [
      ["antigravity", "antigravity_jk10", "anthropic/claude-sonnet-5-5", "claude"],
      ["pi", "pi_default", "openai/gpt-6.3-astra", "codex"],
      ["pi", "pi_default", "openai/o3-mini", "codex"],
      ["pi", "pi_default", "google/gemini-4-neon", "gemini"],
      [null, null, "us.anthropic.claude-sonnet-5-5", "claude"],
      [null, null, "claude-opus-5-5:thinking", "claude"],
      [null, null, "openai:gpt-6.3-astra", "codex"],
      [null, null, "o365-custom", null],
    ] as const) {
      assert.strictEqual(ProposalGate.familyOf(p, i, m), want, String(m));
    }
    for (const [text, want] of [
      ["VERDICT: ACCEPT\nUpdated:\nVERDICT: REJECT (critical bug)", null],
      ["VERDICT: ACCEPT\nVERDICT: accept", null],
      ["**VERDICT: ACCEPT", null],
      ["```VERDICT: ACCEPT```\nVERDICT: REJECT", "REJECT"],
      ["VERDICT: ACCEPT\nSEALED_EXERCISES: none", "ACCEPT"],
    ] as const) {
      assert.strictEqual(ProposalGate.parseVerdict(text), want, text);
    }
  });

  const LINE = "WHERE_IT_WORKS: NOTHING AUTOMATIC | One trial.";
  const DRAFT =
    "## Summary\n- You want: a readable answer.\n- Changes: the card shows it.\n- Decision: approve it or not.\n";
  const PRIOR = "c".repeat(64);
  const SPLIT_DRAFT = `${DRAFT}## Split positions\nRound 1 (${PRIOR}) disagreed as well.\n`;
  it.effect.each([
    ["an accepted review", DRAFT, [{ reply: LINE }], "READY", "One trial."],
    [
      "the latest one",
      DRAFT,
      [{ minute: 9, reply: LINE }, { reply: "Fine." }],
      "READY",
      "One trial.",
    ],
    ["no line", DRAFT, [{ reply: "Fine." }], "READY", "missing"],
    ["a line that is not first", DRAFT, [{ reply: `Fine.\n${LINE}` }], "READY", "missing"],
    ["an unknown label", DRAFT, [{ reply: "WHERE_IT_WORKS: MAYBE | x" }], "READY", "missing"],
    ["no sentence", DRAFT, [{ reply: "WHERE_IT_WORKS: BUILT IN | " }], "READY", "missing"],
    ["a rejection", DRAFT, [{ reply: LINE, verdict: "REJECT" }], "REVIEW_REJECTED", undefined],
    ["a running review", DRAFT, [{ reply: LINE, status: "running" }], "REVIEW_RUNNING", undefined],
    [
      "a split",
      SPLIT_DRAFT,
      [
        { hash: PRIOR, minute: 1, reply: LINE, verdict: "REJECT" },
        { reply: LINE, verdict: "REJECT" },
      ],
      "SPLIT",
      undefined,
    ],
  ] as ReadonlyArray<
    readonly [
      string,
      string,
      ReadonlyArray<{
        readonly reply: string;
        readonly verdict?: string;
        readonly status?: string;
        readonly minute?: number;
        readonly hash?: string;
      }>,
      string,
      string | undefined,
    ]
  >)("where it works is read from accepted reviews only: %s", ([, draft, reviews, code, want]) =>
    Effect.gen(function* () {
      const sha = ProposalGate.canonicalSha256(draft);
      const run = {
        runId: "run",
        provider: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        requestedAt: at(0),
        completedAt: null,
      };
      const records = reviews.map((spec, index): ProposalGate.ReviewRecord => ({
        ...run,
        threadId: `review-${index}`,
        projectId: "p",
        title: "",
        createdAt: at(spec.minute ?? 5),
        parentThreadId: PARENT,
        parentRun: run,
        status: spec.status ?? "completed",
        provider: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.3-astra",
        completedAt: at(spec.minute ?? 5),
        userText: brief(spec.hash ?? sha),
        assistantText: `${spec.reply}\nVERDICT: ${spec.verdict ?? "ACCEPT"}`,
      }));
      const gate = yield* ProposalGate.checkDraftText(draft, () => Effect.succeed(records), {
        draftPath: "C:/x.md",
      });
      assert.strictEqual(gate.code, code);
      const answer = gate.whereItWorks;
      assert.strictEqual(answer?.status === "reported" ? answer.summary : answer?.status, want);
    }),
  );

  it.effect("same-family no-verdict attempts do not lock a clean cross-family ACCEPT", () =>
    Effect.gen(function* () {
      const result = yield* scenario(
        Effect.all([
          child({ id: "ok-a", created: 10, brief: brief(HASH_A), reply: "VERDICT: ACCEPT" }),
          child({
            id: "sf-cancel",
            created: 12,
            brief: brief(HASH_A),
            model: "anthropic/claude-opus-5-5",
            instance: "antigravity_jk10",
            status: "cancelled",
          }),
          child({
            id: "sf-done",
            created: 13,
            brief: brief(HASH_A),
            model: "claude-sonnet-5-5",
            instance: "claudeAgent_2",
            reply: "No verdict.",
          }),
        ]),
      );
      assert.strictEqual(result.state, "accepted");
      assert.deepStrictEqual(result.reviewThreadIds, ["thread:delegated-task:ok-a"]);
    }),
  );

  it.effect(
    "blocks review credit on executedModel mismatch while allowing thinking-level suffixes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const draftBody = [
          "# Proposal",
          "## Observed facts & file paths",
          "Observed in `apps/server/src/orchestration-v2/ProposalGate.ts`.",
          "## Exact change",
          "Block cross-family review credit when executedModel mismatches requested model.",
          "## Rejected alternatives",
          "Allowing silent model downgrades without verification.",
          "## Not covered",
          "UI copy changes outside server proposal gating.",
          "## Undo / cost",
          "Revert the commit; zero runtime spend.",
          "## Summary",
          "- **You want:** Honest review model verification.",
          "- **Changes:** Enforce executedModel matching in ProposalGate.",
          "- **Decision:** Approve or request changes.",
        ].join("\n\n");
        const sha = ProposalGate.canonicalSha256(draftBody);

        yield* parent;
        const badTid = yield* child({
          id: "downgraded",
          created: 10,
          brief: brief(sha),
          model: "gemini-4-neon",
          instance: "antigravity_jk10",
          reply: "VERDICT: ACCEPT",
        });
        yield* insert("orchestration_v2_projection_provider_turns", {
          provider_turn_id: "pt-bad-1",
          thread_id: badTid,
          provider_thread_id: "pthr-bad",
          node_id: "node-bad",
          run_attempt_id: "att-bad",
          ordinal: 1,
          status: "completed",
          payload_json: { model: "gemini-4-carbon" },
        });

        const lookup = ProposalGate.sqlReviewLookup(sql);
        const blocked = yield* ProposalGate.checkDraftText(draftBody, lookup);
        assert.strictEqual(blocked.ok, false);
        assert.strictEqual(blocked.code, "MODEL_MISMATCH");
        assert.include(blocked.line, "gemini-4-neon");
        assert.include(blocked.line, "gemini-4-carbon");
        const blockedTurn = yield* status;
        assert.notStrictEqual(blockedTurn.state, "accepted");

        const okTid = yield* child({
          id: "thinking-suffix",
          created: 12,
          brief: brief(sha),
          model: "gemini-4-neon",
          instance: "antigravity_jk10",
          reply: "VERDICT: ACCEPT",
        });
        yield* insert("orchestration_v2_projection_provider_turns", {
          provider_turn_id: "pt-ok-1",
          thread_id: okTid,
          provider_thread_id: "pthr-ok",
          node_id: "node-ok",
          run_attempt_id: "att-ok",
          ordinal: 1,
          status: "completed",
          payload_json: { model: "gemini-4-neon-high" },
        });

        const ready = yield* ProposalGate.checkDraftText(draftBody, lookup);
        assert.strictEqual(ready.ok, true);
        assert.strictEqual(ready.code, "READY");
        assert.deepStrictEqual(ready.reviewThreadIds, [okTid]);
        const readyTurn = yield* status;
        assert.strictEqual(readyTurn.state, "accepted");
        assert.deepStrictEqual(readyTurn.reviewThreadIds, [okTid]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("a server-assembled brief names its proposal only in the leading header", () =>
    Effect.gen(function* () {
      const sha = ProposalGate.canonicalSha256(DRAFT);
      const diff = `+PROPOSAL_SHA256: ${HASH_B}\nPROPOSAL_SHA256: ${HASH_B}\nPACKET_SHA256: ${HASH_B}`;
      const header = `PROPOSAL_SHA256: ${sha}\nPROPOSAL_PATH: C:/x.md`;
      yield* parent;
      // A Git review whose BASE_RECORD cites a proposal hash must not earn a proposal-review badge.
      const gitBase = serverBrief(`WORKTREE: C:/repo\nBASE_RECORD: PROPOSAL_SHA256: ${HASH_A}`);
      yield* child({ id: "git-base", created: 9, brief: gitBase, reply: "VERDICT: ACCEPT" });
      assert.deepStrictEqual(yield* status, { state: "none", families: [], reviewThreadIds: [] });
      const real = yield* child({
        id: "real",
        created: 10,
        brief: serverBrief(header, diff),
        reply: "VERDICT: REJECT",
      });
      // Accepts another draft by name, and a Git review that only quotes a proposal hash.
      yield* child({ id: "b", created: 11, brief: brief(HASH_B), reply: "VERDICT: ACCEPT" });
      const git = serverBrief("WORKTREE: C:/repo", `PROPOSAL_SHA256: ${sha}`);
      yield* child({ id: "git", created: 12, brief: git, reply: "VERDICT: REJECT" });
      const sql = yield* SqlClient.SqlClient;
      const gate = yield* ProposalGate.checkDraftText(DRAFT, ProposalGate.sqlReviewLookup(sql));
      assert.strictEqual(gate.code, "REVIEW_REJECTED");
      assert.deepStrictEqual(gate.reviewThreadIds, [real]);
      assert.deepStrictEqual(yield* status, {
        state: "rejected",
        families: [],
        reviewThreadIds: [real],
      });
      const task = `BRIEF_SOURCE: server-assembled\n${header}\n\n${diff}`;
      assert.include(localTaskPrompt({ role: "review", task }), "WHERE_IT_WORKS: BUILT IN |");
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("a follow-up in a server-assembled review never changes what that review decided", () =>
    Effect.gen(function* () {
      const other = `${DRAFT}Revised.\n`;
      const [shaA, shaB] = [DRAFT, other].map(ProposalGate.canonicalSha256);
      const header = (sha: string | undefined) =>
        serverBrief(`PROPOSAL_SHA256: ${sha}\nPROPOSAL_PATH: C:/x.md`);
      const sql = yield* SqlClient.SqlClient;
      const lookup = ProposalGate.sqlReviewLookup(sql);
      const check = (draft: string) =>
        ProposalGate.checkDraftText(draft, lookup, { draftPath: "C:/x.md" });
      yield* parent;
      const reused = yield* child({
        id: "reused",
        created: 10,
        brief: header(shaA),
        reply: "VERDICT: REJECT",
      });
      yield* laterRun(reused, 2, brief(shaB!), "VERDICT: ACCEPT");
      assert.strictEqual((yield* check(DRAFT)).code, "REVIEW_REJECTED");
      assert.strictEqual((yield* check(other)).code, "NO_REVIEW");
      yield* child({ id: "r2", created: 11, brief: header(HASH_A), reply: "VERDICT: REJECT" });
      const next = { sha256: HASH_B, canonPath: ProposalGate.canonicalPathKey("C:/x.md") };
      assert.include(
        yield* ProposalGate.reviewDispatchRefusal(next, lookup, false),
        "TWO_ROUND_CAP_REACHED",
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect(
    "an automatic continuation answers for the review it continues; a follow-up does not",
    () =>
      Effect.gen(function* () {
        const header = `PROPOSAL_SHA256: ${ProposalGate.canonicalSha256(DRAFT)}`;
        const sql = yield* SqlClient.SqlClient;
        const check = ProposalGate.checkDraftText(DRAFT, ProposalGate.sqlReviewLookup(sql));
        yield* parent;
        const cut = yield* child({
          id: "cut",
          created: 10,
          brief: serverBrief(header),
          status: "interrupted",
          tasks: [{ status: "completed", ended: 25 }],
        });
        yield* laterRun(cut, 2, "Continue.", "Waiting.", { restartContinuationOfRunId: "cut-run" });
        yield* laterRun(cut, 3, "Continue.", "VERDICT: ACCEPT", {
          usageLimitContinuationOfRunId: `${cut}-run-2`,
        });
        yield* laterRun(cut, 4, "And now?", "VERDICT: REJECT", { delegatedTaskId: "follow-up" });
        yield* insert("orchestration_v2_projection_provider_turns", {
          provider_turn_id: "follow-up-turn",
          thread_id: cut,
          run_attempt_id: `${cut}-run-4-attempt`,
          ordinal: 4,
          payload_json: { model: "gemini-4-carbon", runAttemptId: `${cut}-run-4-attempt` },
        });
        assert.strictEqual((yield* check).code, "READY");
        // The review's own work was lost, and the follow-up's finished task does not restore it.
        yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'failed'`;
        yield* insert("orchestration_v2_projection_subagents", {
          subagent_id: "follow-up",
          thread_id: PARENT,
          child_thread_id: cut,
          origin: "app_owned",
          status: "completed",
          started_at: at(28),
          completed_at: at(29),
          payload_json: {},
        });
        assert.strictEqual((yield* check).code, "MISSING_VERDICT_LINE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("a third review of a path is refused, also for a draft reviewed at another path", () =>
    Effect.gen(function* () {
      const [h1, h2, h3, h4] = ["1", "2", "3", "4"].map((digit) => digit.repeat(64));
      const review = (id: string, hash: string | undefined, path: string, spec: object) =>
        child({
          id,
          created: 10,
          brief: `PROPOSAL_SHA256: ${hash}\nPROPOSAL_PATH: ${path}`,
          ...spec,
        });
      yield* parent;
      yield* review("one", h1, "C:/X.md", { reply: "VERDICT: REJECT" });
      yield* review("two", h2, "C:/X.md", { reply: "VERDICT: ACCEPT WITH CHANGES" });
      yield* review("three", h3, "C:/other.md", { reply: "VERDICT: ACCEPT WITH CHANGES" });
      yield* review("four", h4, "C:/running.md", { status: "running" });
      const sql = yield* SqlClient.SqlClient;
      const refusal = (sha256: string | undefined, path: string, priorSha256?: string) =>
        ProposalGate.reviewDispatchRefusal(
          { sha256: sha256!, canonPath: ProposalGate.canonicalPathKey(path), priorSha256 },
          ProposalGate.sqlReviewLookup(sql),
          false,
        );
      assert.include(yield* refusal(h3, "C:/X.md"), "TWO_ROUND_CAP_REACHED");
      assert.include(yield* refusal(HASH_A, "C:/X.md", h3), "TWO_ROUND_CAP_REACHED");
      assert.include(yield* refusal(HASH_A, "C:/new.md", HASH_B), "NO_REVIEW");
      assert.include(yield* refusal(HASH_A, "C:/new.md", h4), "NO_REVIEW");
      assert.isUndefined(yield* refusal(HASH_A, "C:/new.md", h3));
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});
