// oxlint-disable effecttsgo/node-builtin-import -- fixtures are written and the pinned Python is run outside Effect.
// Cross-language parity: every fixture goes through the pinned T3 Setup proposal_gate.py and
// t3_registry.py and through ProposalGate.ts against the same SQLite file, and both must agree
// byte for byte on hashes, verdicts, error codes and the gate's printed line.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ProposalGate from "./ProposalGate.ts";

const STORE =
  process.env.T3_PROPOSAL_GATE_STORE ?? "C:/Users/junny/Documents/UNIFIED AI DOCUMENTS/T3-memory";
const PINNED = {
  "t3-setup/proposal-gate/proposal_gate.py":
    "dc62a8d676424db046ce0de7856aaf06bc36688cbc83cf05034bdb77f4c87d21",
  "t3_registry.py": "46ddc863007209e971c2a90bc8d0f3263fc6c5218432b0a14cda9ec4a3fe4f9b",
} as const;
const HARNESS = NodePath.join(import.meta.dirname, "testkit", "proposalGateParity.py");

const sha256File = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

interface PythonDraftResult {
  readonly decodeError?: string;
  readonly splitError?: string | null;
  readonly summaryOk?: boolean;
  readonly summaryMessage?: string | null;
  readonly sha256?: string;
  readonly rc?: number;
  readonly out?: string;
}
interface PythonResult {
  readonly drafts: Record<string, PythonDraftResult>;
  readonly verdicts: Record<string, string | null>;
  readonly families: ReadonlyArray<string | null>;
  readonly dbPath: string;
}

function runPython(spec: unknown, work: string): PythonResult {
  const specPath = NodePath.join(work, `spec-${NodeCrypto.randomUUID()}.json`);
  NodeFS.writeFileSync(specPath, JSON.stringify(spec), "utf8");
  const stdout = NodeChildProcess.execFileSync(
    "py",
    [
      "-I",
      "-B",
      "-X",
      "utf8",
      HARNESS,
      STORE,
      specPath,
      NodePath.join(work, NodeCrypto.randomUUID()),
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return JSON.parse(stdout) as PythonResult;
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const summary = (want = "Long threads to keep going on their own instead of going quiet.") =>
  [
    "## Summary",
    `- **You want:** ${want}`,
    "- **Changes:** Updates context_reminder.py to re-remind every two turns after compaction.",
    "- **Decision:** Reply approve to install the updated reminder script on Claude and Codex.",
    "",
  ].join("\n");

const draft = (title: string, extra = "") =>
  `# Proposal: ${title}\n\n## Recommendation\nUse persistent state for ${title}.\n\n${summary()}${extra}`;

const DRAFTS: Record<string, Uint8Array> = {
  ready: Buffer.from(draft("Ready")),
  readyCrlf: Buffer.from(draft("Ready").replaceAll("\n", "\r\n")),
  readyLoneCr: Buffer.from(draft("Ready").replaceAll("\n", "\r")),
  readyBom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(draft("Ready"))]),
  readyWithHistory: Buffer.from(
    `${draft("Ready")}\n\n## Review History\n- Round 1: accepted by Gemini.\n### Notes\nfine\n`,
  ),
  unicodeSeparators: Buffer.from(
    draft("Separators").replace(
      "Long threads",
      "Long\u2028threads keep\u2029going, with ſummary and \u212a letters",
    ) + "\u2028## Not a heading\n",
  ),
  separatorHeading: Buffer.from(
    `# P\n\n## Summary\u2028- You want: something long enough here\n- Changes: also long enough here\n- Decision: also long enough here\n`,
  ),
  caseFoldHeading: Buffer.from(
    `# P\n\n## ſUMMARY\n- You want: something long enough here\n- CHANGES: also long enough here\n- decision: also long enough here\n`,
  ),
  noReview: Buffer.from(draft("Nobody reviewed")),
  sameFamily: Buffer.from(draft("Same family")),
  ag3pClaude: Buffer.from(draft("Antigravity third-party Claude")),
  running: Buffer.from(draft("Running")),
  missingVerdict: Buffer.from(draft("Missing verdict")),
  crashed: Buffer.from(draft("Crashed")),
  rejected: Buffer.from(draft("Rejected")),
  changes: Buffer.from(draft("Changes")),
  replyCrlf: Buffer.from(draft("Reply CRLF")),
  modelSwitch: Buffer.from(draft("Model switch")),
  crossProject: Buffer.from(draft("Cross project")),
  conflict: Buffer.from(draft("Conflict")),
  splitPrior: Buffer.from(draft("Split prior")),
  headingAfter: Buffer.from(`${draft("Heading after")}\n## Review History\n- r1\n\n## Later\nx\n`),
  missingSummary: Buffer.from("# P\n\n## Recommendation\nDo the thing that matters.\n"),
  oldForm: Buffer.from(
    "# P\n\n## In my own words\nGoal: keep long threads going without silent stops.\n",
  ),
  shortSummary: Buffer.from(
    "# P\n\n## Summary\n- You want: short\n- **Changes:** `a b c`\n- Decision: Reply approve to install it.\n",
  ),
  missingLabel: Buffer.from(
    "# P\n\n## Summary\n- You want: Long threads keep going alone.\n- Decision: Reply approve to install it.\n",
  ),
  invalidUtf8: Buffer.concat([Buffer.from(draft("Bad bytes")), Buffer.from([0xc3, 0x28, 0xff])]),
  shaAdjacentUnicode: Buffer.from(draft("Adjacent")),
  // Python's \s keeps U+FEFF and strips U+0085; JavaScript's does the opposite.
  pySpaceBom: Buffer.from(
    "# P\n\n## Summary\n- You want: abcdefgh\ufeff\ufeff\n- Changes: also long enough here\n- Decision: also long enough here\n",
  ),
  pySpaceNel: Buffer.from(
    "# P\n\n## Summary\n- You want: abcdefgh\u0085\u0085\u001c\n- Changes: also long enough here\n- Decision: also long enough here\n",
  ),
  // Python counts code points: six emoji are six characters, not twelve.
  astral: Buffer.from(
    "# P\n\n## Summary\n- You want: 😀😀😀😀😀😀\n- Changes: also long enough here\n- Decision: also long enough here\n",
  ),
  orphan: Buffer.from(draft("Orphan review")),
  separatorAfterHistory: Buffer.from(
    `${draft("Separator after history")}\n## Review History\n## a\u2028b\n`,
  ),
};

const VERDICT_TEXTS: Record<string, string> = {
  plain: "Looks right.\nVERDICT: ACCEPT",
  bold: "Notes.\n**VERDICT: ACCEPT WITH CHANGES**\n",
  padded: "  VERDICT: REJECT  \nafter",
  lastWins: "VERDICT: REJECT\nlater\nVERDICT: ACCEPT\n",
  lowercase: "verdict: accept\nVERDICT: accept",
  crlf: "text\r\nVERDICT: ACCEPT\r\n",
  loneCr: "text\rVERDICT: ACCEPT\r",
  separator: "text\u2028VERDICT: ACCEPT",
  prose: "I would say the verdict is accept overall.",
  inline: "My VERDICT: ACCEPT is final",
  tabs: "\tVERDICT:\tACCEPT\t",
  empty: "",
};

const FAMILIES: ReadonlyArray<readonly [string | null, string | null, string | null]> = [
  ["antigravity", "antigravity_jk10", "claude-sonnet-5-5"],
  ["antigravity", "antigravity_jk10", "gemini-4-neon"],
  ["codex", "codex", "gpt-6.2-astra"],
  [null, null, "o3-mini"],
  [null, null, "o4"],
  [null, null, "some-codex-model"],
  ["claudeAgent", "claudeAgent_2", null],
  ["openai", null, "unknown"],
  [null, "Antigravity-jk12", ""],
  [null, null, null],
  ["CLAUDE", null, "GEMINI-4"],
  [null, null, "o1"],
];

const PARENT = "parent-thread";
const SWITCH_PARENT = "switch-parent";
const at = (minute: number) => `2026-12-10T18:${String(minute).padStart(2, "0")}:00Z`;

interface Child {
  readonly id: string;
  readonly hash: string;
  readonly model: string;
  readonly provider: string;
  readonly status: string;
  readonly reply?: string;
  readonly parent?: string;
  readonly project?: string;
  readonly created?: string;
}

function buildDb(sha: (name: string) => string) {
  const children: Array<Child> = [
    {
      id: "c-ready",
      hash: sha("ready"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
    },
    {
      id: "c-same",
      hash: sha("sameFamily"),
      model: "claude-fable-5-2",
      provider: "claudeAgent_2",
      status: "completed",
      reply: "VERDICT: ACCEPT",
    },
    {
      id: "c-ag3p",
      hash: sha("ag3pClaude"),
      model: "claude-sonnet-5-5",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
    },
    {
      id: "c-running",
      hash: sha("running"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "running",
    },
    {
      id: "c-noverdict",
      hash: sha("missingVerdict"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "I think it is fine.",
    },
    {
      id: "c-crashed",
      hash: sha("crashed"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
    },
    {
      id: "c-rejected",
      hash: sha("rejected"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-changes",
      hash: sha("changes"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "**VERDICT: ACCEPT WITH CHANGES**",
    },
    {
      id: "c-crlf",
      hash: sha("replyCrlf"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "Fine.\r\nVERDICT: ACCEPT\r\n",
    },
    {
      id: "c-switch",
      hash: sha("modelSwitch"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      parent: SWITCH_PARENT,
      created: at(30),
    },
    {
      id: "c-xproj",
      hash: sha("crossProject"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      project: "other-project",
    },
    {
      id: "c-conflict-a",
      hash: sha("conflict"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
    },
    {
      id: "c-conflict-b",
      hash: sha("conflict"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-split-prior",
      hash: sha("splitPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-split-now",
      hash: sha("split"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-r1a",
      hash: sha("round1Rejects"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-r1b",
      hash: sha("round1Rejects"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
    },
    {
      id: "c-deleted",
      hash: sha("noReview"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
    },
    // Its parent thread is gone, so its author family is unknown and its ACCEPT is not cross-family.
    {
      id: "c-orphan",
      hash: sha("orphan"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      parent: "ghost-parent",
    },
  ];
  const threads: Array<Record<string, unknown>> = [
    {
      thread_id: PARENT,
      project_id: "t3-setup",
      payload_json: { createdAt: at(0), title: "Parent" },
      provider_instance_id: "claudeAgent_2",
      default_provider: "claudeAgent",
    },
    {
      thread_id: SWITCH_PARENT,
      project_id: "t3-setup",
      payload_json: { createdAt: at(0), title: "Switch" },
      provider_instance_id: "claudeAgent_2",
      default_provider: "claudeAgent",
    },
  ];
  const runs: Array<Record<string, unknown>> = [
    {
      run_id: "p-run-1",
      thread_id: PARENT,
      ordinal: 1,
      status: "completed",
      payload_json: {
        provider: "claudeAgent",
        providerInstanceId: "claudeAgent_2",
        requestedAt: at(0),
        modelSelection: { model: "claude-opus-5-5" },
      },
    },
    {
      run_id: "s-run-1",
      thread_id: SWITCH_PARENT,
      ordinal: 1,
      status: "completed",
      payload_json: {
        provider: "antigravity",
        providerInstanceId: "antigravity_jk10",
        requestedAt: at(0),
        modelSelection: { model: "gemini-4-neon" },
      },
    },
    {
      run_id: "s-run-2",
      thread_id: SWITCH_PARENT,
      ordinal: 2,
      status: "completed",
      payload_json: {
        provider: "claudeAgent",
        providerInstanceId: "claudeAgent_2",
        requestedAt: at(50),
        modelSelection: { model: "claude-opus-5-5" },
      },
    },
  ];
  const messages: Array<Record<string, unknown>> = [];
  for (const child of children) {
    const tid = `thread:delegated-task:${child.id}`;
    threads.push({
      thread_id: tid,
      project_id: child.project ?? "t3-setup",
      payload_json: {
        createdAt: child.created ?? at(10),
        title: child.id,
        lineage: { parentThreadId: child.parent ?? PARENT, relationshipToParent: "subagent" },
      },
      provider_instance_id: child.provider,
      default_provider: child.provider,
      ...(child.id === "c-deleted" ? { deleted_at: at(20) } : {}),
    });
    runs.push({
      run_id: `${child.id}-run`,
      thread_id: tid,
      ordinal: 1,
      status: child.status,
      payload_json: {
        providerInstanceId: child.provider,
        requestedAt: at(10),
        modelSelection: { model: child.model },
      },
    });
    messages.push({
      message_id: `${child.id}-brief`,
      thread_id: tid,
      run_id: `${child.id}-run`,
      role: "user",
      created_at: at(10),
      payload_json: { text: `PROPOSAL_SHA256: ${child.hash}\nPROPOSAL_PATH: C:/x.md\nReview it.` },
    });
    if (child.reply !== undefined) {
      messages.push({
        message_id: `${child.id}-reply`,
        thread_id: tid,
        run_id: `${child.id}-run`,
        role: "assistant",
        created_at: at(12),
        payload_json: { text: child.reply },
      });
    }
  }
  return {
    orchestration_v2_projection_threads: threads,
    orchestration_v2_projection_runs: runs,
    orchestration_v2_projection_messages: messages,
  };
}

const withFixtureDb = <A, E>(
  filename: string,
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* use(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));

describe("ProposalGate parity with pinned proposal_gate.py", () => {
  it("runs against the pinned Python files", () => {
    for (const [file, expected] of Object.entries(PINNED)) {
      assert.strictEqual(
        sha256File(NodePath.join(STORE, file)),
        expected,
        `${file} changed: re-pin and re-run parity`,
      );
    }
  });

  it.effect("matches hashes, structure checks, verdicts, families and every gate line", () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-parity-"));
      // Pass 1: hashes only, so the database can name each draft's hash.
      const baseDrafts: Record<string, string> = {};
      for (const [name, bytes] of Object.entries(DRAFTS))
        baseDrafts[name] = Buffer.from(bytes).toString("base64");
      const pass1 = runPython({ db: null, drafts: baseDrafts }, work);
      const sha = (name: string) => {
        const value = pass1.drafts[name]?.sha256 ?? splitHashes[name];
        if (value === undefined) throw new Error(`no hash for ${name}`);
        return value;
      };
      // SPLIT drafts cite the hashes of earlier rounds in `## Split positions`.
      const splitPriorSha = pass1.drafts.splitPrior!.sha256!;
      const splitText = draft(
        "Split",
        `\n## Split positions\nRound 1 (${splitPriorSha}) was rejected by Gemini; Codex disagrees in round 2.\n`,
      );
      const round1Text = draft(
        "Round one",
        `\n## Split positions\nBoth reviewers rejected ${"0".repeat(64)} in parallel.\n`,
      );
      const adjacentText = draft(
        "Adjacent",
        `\n## Split positions\nCited éé${splitPriorSha}é and _${splitPriorSha} only.\n`,
      );
      const extraDrafts: Record<string, string> = {
        split: b64(splitText),
        round1Rejects: b64(round1Text),
        shaAdjacentUnicode: b64(adjacentText),
      };
      const pass1b = runPython({ db: null, drafts: extraDrafts }, work);
      const splitHashes: Record<string, string> = Object.fromEntries(
        Object.entries(pass1b.drafts).map(([name, value]) => [name, value.sha256!]),
      );
      const allDrafts = { ...baseDrafts, ...extraDrafts };
      // Adjacent-unicode draft: give its current hash a rejecting cross review so the split rule is reached.
      const db = buildDb((name) =>
        name === "shaAdjacentUnicode" ? splitHashes.shaAdjacentUnicode! : sha(name),
      );
      db.orchestration_v2_projection_threads.push({
        thread_id: "thread:delegated-task:c-adjacent",
        project_id: "t3-setup",
        payload_json: {
          createdAt: at(10),
          title: "adj",
          lineage: { parentThreadId: PARENT, relationshipToParent: "subagent" },
        },
        provider_instance_id: "codex",
        default_provider: "codex",
      });
      db.orchestration_v2_projection_runs.push({
        run_id: "c-adjacent-run",
        thread_id: "thread:delegated-task:c-adjacent",
        ordinal: 1,
        status: "completed",
        payload_json: { providerInstanceId: "codex", modelSelection: { model: "gpt-6.2-astra" } },
      });
      db.orchestration_v2_projection_messages.push(
        {
          message_id: "c-adjacent-brief",
          thread_id: "thread:delegated-task:c-adjacent",
          run_id: "c-adjacent-run",
          role: "user",
          created_at: at(10),
          payload_json: { text: `PROPOSAL_SHA256: ${splitHashes.shaAdjacentUnicode}` },
        },
        {
          message_id: "c-adjacent-reply",
          thread_id: "thread:delegated-task:c-adjacent",
          run_id: "c-adjacent-run",
          role: "assistant",
          created_at: at(12),
          payload_json: { text: "VERDICT: REJECT" },
        },
      );
      const python = runPython(
        { db, drafts: allDrafts, verdicts: VERDICT_TEXTS, families: FAMILIES },
        work,
      );

      const results = yield* withFixtureDb(python.dbPath, (sql) =>
        Effect.forEach(Object.entries(allDrafts), ([name, encoded]) =>
          ProposalGate.checkDraftBytes(Buffer.from(encoded, "base64"), (hash) =>
            ProposalGate.reviewChildrenByHash(sql, hash),
          ).pipe(Effect.map((result) => [name, result] as const)),
        ),
      );
      const expectedCodes: Record<string, string> = {
        ready: "READY",
        readyCrlf: "READY",
        readyLoneCr: "READY",
        readyWithHistory: "BLOCKED",
        noReview: "NO_REVIEW",
        sameFamily: "SAME_FAMILY",
        ag3pClaude: "SAME_FAMILY",
        running: "REVIEW_RUNNING",
        missingVerdict: "MISSING_VERDICT_LINE",
        crashed: "MISSING_VERDICT_LINE",
        rejected: "REVIEW_REJECTED",
        changes: "CHANGES_NEED_CONFIRMATION",
        replyCrlf: "MISSING_VERDICT_LINE",
        modelSwitch: "SAME_FAMILY",
        crossProject: "READY",
        conflict: "REVIEW_REJECTED",
        split: "SPLIT",
        round1Rejects: "REVIEW_REJECTED",
        headingAfter: "HEADING_AFTER_REVIEW_HISTORY",
        missingSummary: "MISSING_SUMMARY",
        oldForm: "MISSING_SUMMARY",
        shortSummary: "MISSING_SUMMARY",
        missingLabel: "MISSING_SUMMARY",
        invalidUtf8: "INVALID_UTF8",
        pySpaceBom: "NO_REVIEW",
        pySpaceNel: "MISSING_SUMMARY",
        astral: "MISSING_SUMMARY",
        orphan: "SAME_FAMILY",
        separatorAfterHistory: "HEADING_AFTER_REVIEW_HISTORY",
      };
      for (const [name, ts] of results) {
        const py = python.drafts[name]!;
        if (py.decodeError !== undefined) {
          assert.strictEqual(ts.code, "INVALID_UTF8", `${name}: both must refuse invalid UTF-8`);
          continue;
        }
        assert.strictEqual(ts.sha256, py.sha256, `${name}: canonical hash`);
        assert.strictEqual(ts.splitError, py.splitError, `${name}: split error`);
        assert.strictEqual(ts.summaryOk, py.summaryOk, `${name}: summary ok`);
        assert.strictEqual(ts.summaryMessage, py.summaryMessage, `${name}: summary message`);
        assert.strictEqual(ts.exitCode, py.rc, `${name}: exit code`);
        assert.strictEqual(ts.line, py.out, `${name}: gate line`);
        const expected = expectedCodes[name];
        if (expected !== undefined && expected !== "BLOCKED")
          assert.strictEqual(ts.code, expected, `${name}: code`);
      }
      // The hash ignores BOM? No: Python keeps U+FEFF, so the BOM draft hashes differently.
      assert.notStrictEqual(python.drafts.readyBom!.sha256, python.drafts.ready!.sha256);
      assert.strictEqual(python.drafts.readyCrlf!.sha256, python.drafts.ready!.sha256);
      assert.strictEqual(python.drafts.readyWithHistory!.sha256, python.drafts.ready!.sha256);

      for (const [name, text] of Object.entries(VERDICT_TEXTS)) {
        assert.strictEqual(
          ProposalGate.parseVerdict(text),
          python.verdicts[name],
          `verdict ${name}`,
        );
      }
      FAMILIES.forEach((triple, index) => {
        assert.strictEqual(
          ProposalGate.familyOf(...triple),
          python.families[index],
          `family ${triple.join("/")}`,
        );
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed when the database is missing or not a database", () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-dbfail-"));
      const corrupt = NodePath.join(work, "corrupt.sqlite");
      NodeFS.writeFileSync(
        corrupt,
        "this is not a sqlite database at all, not even close".repeat(40),
      );
      const missing = NodePath.join(work, "missing", "statev2.sqlite");
      for (const dbPath of [corrupt, missing]) {
        const python = runPython(
          { db: null, dbPathOverride: dbPath, drafts: { ready: b64(draft("Ready")) } },
          work,
        );
        assert.isTrue(python.drafts.ready!.out!.startsWith("BLOCKED: DB_UNAVAILABLE"));
        const result = yield* ProposalGate.checkDraftBytes(Buffer.from(draft("Ready")), (hash) =>
          withFixtureDb(dbPath, (sql) => ProposalGate.reviewChildrenByHash(sql, hash)).pipe(
            Effect.mapError((cause) => new ProposalGate.ProposalGateDbError({ cause })),
          ),
        );
        assert.strictEqual(result.code, "DB_UNAVAILABLE");
        assert.strictEqual(result.exitCode, 2);
        assert.isTrue(result.line.startsWith("BLOCKED: DB_UNAVAILABLE"));
        assert.isFalse(result.ok);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
