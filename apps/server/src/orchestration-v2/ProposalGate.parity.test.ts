// oxlint-disable effecttsgo/node-builtin-import -- fixtures are written and the pinned Python is run outside Effect.
// Cross-language parity: every fixture goes through the pinned T3 Setup proposal_gate.py and
// t3_registry.py and through ProposalGate.ts against the same SQLite file, and both must agree
// byte for byte on hashes, verdicts, timestamps, paths, error codes and the gate's printed line,
// except for RETIRED_WORDING and RETIRED_PINNED_PATHS.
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
  process.env.T3_PROPOSAL_GATE_STORE ??
  NodePath.join(NodeOS.homedir(), "Documents", "UNIFIED AI DOCUMENTS", "T3-memory");
const GATE_SCRIPT = NodePath.join(STORE, "t3-setup", "proposal-gate", "proposal_gate.py");
const HARNESS = NodePath.join(import.meta.dirname, "..", "..", "testkit", "proposalGateParity.py");

/** Python names the owner and its own script where JeonGu names the user and `delegate_task`. */
const RETIRED_WORDING = [
  ["(You want: jbk's goal/problem", "(You want: the user's goal/problem"],
  ["(jbk's goal and the problem", "(the user's goal and the problem"],
  ["return to jbk with", "return to the user with"],
  [
    "or revise and re-hash with `proposal_gate.py brief <draft>`.",
    "or revise the draft and dispatch a fresh `delegate_task` `proposalReview`.",
  ],
  [
    "edit the draft, re-hash with `proposal_gate.py brief <draft>`, and run a fresh review.",
    "edit the draft and dispatch a fresh `delegate_task` `proposalReview`.",
  ],
  [
    "Run `proposal_gate.py brief <draft>` and dispatch a cross-family review.",
    "Dispatch a cross-family review with `delegate_task` (`proposalReview.draftPath`).",
  ],
  [
    "Revise the draft, re-run `proposal_gate.py brief <draft>`, and run Round 2 (or add `## Split positions` after Round 2).",
    "Save the revision as a new draft and run Round 2 with `delegate_task` (`proposalReview.priorDraftPath` = the reviewed draft), or include `## Split positions` citing the prior draft's full SHA-256 before running Round 2.",
  ],
  [
    "Adopt the changes and run `proposal_gate.py brief <new-draft> --confirm <old-draft>` for cross-family confirmation.",
    "Save the adopted changes as a new draft and confirm them cross-family with `delegate_task` (`proposalReview.priorDraftPath` = the reviewed draft).",
  ],
] as const;

/** Python still exempts these finished drafts from the factual schema; JeonGu does not. */
const RETIRED_PINNED_PATHS = [
  "t3-setup/reports/obligation-gap-20261212/finish-line-stage3.md",
  "t3-setup/reports/bot-teams-redesign-20261211/proposal-jbk-bots-hmas-v1-20261213.md",
  "research_notes/blind-trial-records-20261215/successor-fixed-input.md",
] as const;

/** Reads the harness's JSON with only the retired wording replaced. */
const parsePython = (stdout: string) =>
  JSON.parse(
    RETIRED_WORDING.reduce((text, [python, jeongu]) => text.replaceAll(python, jeongu), stdout),
  ) as PythonResult;

const sha256File = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

interface RegexScanResult {
  readonly scalarCount: number;
  readonly sha64Prefix: ReadonlyArray<readonly [number, number]>;
  readonly sha64Suffix: ReadonlyArray<readonly [number, number]>;
  readonly pathDot: ReadonlyArray<readonly [number, number]>;
  readonly labelDot: ReadonlyArray<readonly [number, number]>;
  readonly priorShaI: ReadonlyArray<number>;
  readonly proposalShaS: ReadonlyArray<number>;
  readonly proposalPathS: ReadonlyArray<number>;
  readonly proposalShaHex: ReadonlyArray<number>;
  readonly priorShaHex: ReadonlyArray<number>;
  readonly headingSummaryS: ReadonlyArray<number>;
  readonly headingInMyOwnWordsI: ReadonlyArray<number>;
  readonly headingSplitI: ReadonlyArray<number>;
  readonly headingPremiseI: ReadonlyArray<number>;
  readonly headingPremiseK: ReadonlyArray<number>;
  readonly labelDecisionI: ReadonlyArray<number>;
  readonly labelAlternativeI: ReadonlyArray<number>;
  readonly labelWhyStayPivotI: ReadonlyArray<number>;
  readonly labelChangesS: ReadonlyArray<number>;
  readonly labelAssumedS: ReadonlyArray<number>;
  readonly labelYouWantA: ReadonlyArray<number>;
}

interface PythonDraftResult {
  readonly draftPath?: string;
  readonly decodeError?: string;
  readonly splitError?: string | null;
  readonly summaryOk?: boolean;
  readonly summaryMessage?: string | null;
  readonly factualSchemaOk?: boolean;
  readonly factualSchemaMessage?: string | null;
  readonly sha256?: string;
  readonly rc?: number;
  readonly out?: string;
}
interface PythonResult {
  readonly drafts: Record<string, PythonDraftResult>;
  readonly verdicts: Record<string, string | null>;
  readonly families: ReadonlyArray<string | null>;
  readonly isoDates: ReadonlyArray<number | null>;
  readonly canonPaths: ReadonlyArray<string | null>;
  readonly ntNormpaths: ReadonlyArray<string>;
  readonly ntSplitroots: ReadonlyArray<readonly [string, string, string]>;
  readonly regexScans: RegexScanResult | null;
  readonly dbPath: string;
}

type DraftSpec =
  | string
  | {
      readonly b64: string;
      readonly pathName?: string;
      readonly capCutoff?: string;
      readonly schemaCutoff?: string;
    };

function runPython(spec: unknown, work: string, storeDir = STORE): PythonResult {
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
      storeDir,
      specPath,
      NodePath.join(work, NodeCrypto.randomUUID()),
    ],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  return parsePython(stdout);
}

function rleRanges(codePointsList: ReadonlyArray<number>): Array<readonly [number, number]> {
  if (codePointsList.length === 0) return [];
  const out: Array<readonly [number, number]> = [];
  let start = codePointsList[0]!;
  let prev = start;
  for (let i = 1; i < codePointsList.length; i++) {
    const cp = codePointsList[i]!;
    if (cp === prev + 1) {
      prev = cp;
    } else {
      out.push([start, prev]);
      start = cp;
      prev = cp;
    }
  }
  out.push([start, prev]);
  return out;
}

function buildMinimalDb(
  children: ReadonlyArray<
    Child & {
      readonly priorHeaderLabel?: string;
    }
  >,
) {
  const threads: Array<Record<string, unknown>> = [
    {
      thread_id: PARENT,
      project_id: "t3-setup",
      payload_json: { createdAt: at(0), title: "Parent" },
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
  ];
  const messages: Array<Record<string, unknown>> = [];
  for (const child of children) {
    const tid = `thread:delegated-task:${child.id}`;
    const createdAt = child.created ?? postAt(10);
    threads.push({
      thread_id: tid,
      project_id: child.project ?? "t3-setup",
      payload_json: {
        createdAt,
        title: child.id,
        lineage: { parentThreadId: child.parent ?? PARENT, relationshipToParent: "subagent" },
      },
      provider_instance_id: child.provider,
      default_provider: child.provider,
    });
    const runPayload: Record<string, unknown> = {
      providerInstanceId: child.provider,
      requestedAt: child.requestedAt ?? createdAt,
      modelSelection: { model: child.model },
    };
    if (child.completedAt !== undefined && child.completedAt !== null) {
      runPayload.completedAt = child.completedAt;
    }
    runs.push({
      run_id: `${child.id}-run`,
      thread_id: tid,
      ordinal: 1,
      status: child.status,
      payload_json: runPayload,
    });
    const briefLines = [
      `PROPOSAL_SHA256: ${child.hash}`,
      `PROPOSAL_PATH: ${child.proposalPath ?? `C:/isolated/${child.id}.md`}`,
    ];
    if (child.priorHash !== undefined) {
      briefLines.push(`${child.priorHeaderLabel ?? "PRIOR_PROPOSAL_SHA256"}: ${child.priorHash}`);
    }
    briefLines.push("Review it.");
    messages.push({
      message_id: `${child.id}-brief`,
      thread_id: tid,
      run_id: `${child.id}-run`,
      role: "user",
      created_at: createdAt,
      payload_json: { text: briefLines.join("\n") },
    });
    if (child.reply !== undefined) {
      messages.push({
        message_id: `${child.id}-reply`,
        thread_id: tid,
        run_id: `${child.id}-run`,
        role: "assistant",
        created_at: child.completedAt ?? createdAt,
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

const WINDOWS_NORM_CASES: ReadonlyArray<string> = [
  "",
  ".",
  "..",
  "...",
  "a",
  "a/",
  "a/b",
  "a/./b",
  "a/../b",
  "a/../../b",
  "../a",
  "../../a",
  "/",
  "//",
  "///",
  "////",
  "/a",
  "//a",
  "///a",
  "////a",
  "///a/b/c/",
  "////a/b/c/",
  "///a/../b",
  "///../b",
  "//server",
  "//server/",
  "//server/share",
  "//server/share/",
  "//server/share/a",
  "//server/share/a/",
  "//server/share/..",
  "//server/share/../b",
  "//server/share/../../b",
  "//server/share/a/../b",
  "\\\\?\\UNC\\server\\share",
  "\\\\?\\UNC\\server\\share\\",
  "\\\\?\\UNC\\server\\share\\.",
  "\\\\?\\UNC\\server\\share\\..",
  "\\\\?\\UNC\\server\\share\\..\\b",
  "\\\\?\\UNC\\server\\share\\..\\..\\b",
  "\\\\?\\UNC\\server\\share\\a\\..\\b",
  "\\\\?\\UNC\\server\\share\\a\\..\\..\\b",
  "//?/UNC/server/share/../b",
  "//?/unc/server/share/../../b",
  "\\\\?\\UnC\\s\\sh\\..\\b",
  "\\\\?\\UNC\\server",
  "\\\\?\\UNC\\",
  "\\\\?\\UNC",
  "\\\\?\\",
  "\\\\?\\C:",
  "\\\\?\\C:\\",
  "\\\\?\\C:\\a\\..\\b",
  "\\\\?\\C:\\..\\b",
  "\\\\?\\C:\\a\\b\\",
  "\\\\?\\C:\\a\\b\\..\\..\\..",
  "\\\\.\\pipe\\foo",
  "\\\\.\\pipe\\foo\\..\\bar",
  "\\\\.\\C:\\a\\..\\b",
  "\\\\.\\UNC\\server\\share\\..\\b",
  "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\a\\..\\b",
  "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\..\\b",
  "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\",
  "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\a\\..\\b",
  "C:",
  "C:/",
  "C:\\",
  "C:.",
  "C:..",
  "C:a",
  "C:a/b",
  "C:a/../b",
  "C:a/../../b",
  "C:../a",
  "C:/a/../b",
  "C:/../b",
  "C:/../../b",
  "C://a//b/",
  "1:/a/../b",
  ":\\a\\..\\b",
  "C:/reports/a\u2028b/../c\u2029d/",
  "\\\\?\\UNC\\s\\sh\\x\u2028y\\..\\z",
  "C:/reports/Οσ/Plan.md",
  "C:/REPORTS/ΟΣ/PLAN.MD",
  "C:/reports/Straße/Plan.md",
  "C:/reports/µ/Plan.md",
  "C:/reports/ſ/Plan.md",
  "C:/reports/Ꭰ/Plan.md",
  "C:/reports/ꭰ/Plan.md",
  "😀:/a/../b",
  "😀:a/../b",
];

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const bytesB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const summary = (want = "Long threads to keep going on their own instead of going quiet.") =>
  [
    "## Summary",
    `- **You want:** ${want}`,
    "- **Changes:** Updates context_reminder.py to re-remind every two turns after compaction.",
    "- **Decision:** Reply approve to install the updated reminder script on Claude and Codex.",
    "",
  ].join("\n");

const premiseCheck = () =>
  [
    "## Premise check",
    "- **Assumed:** The retry loop could be patched without changing the underlying state model.",
    "- **Alternative:** Replace the ad-hoc flag with an explicit state transition table.",
    "- **Why stay/pivot:** Pivot to the state table so duplicate transitions are unrepresentable.",
    "",
  ].join("\n");

const factualSections = (title: string) =>
  `## Observed facts & file paths\n\`ProposalGate.ts\` checks ${title} against SQLite records.\n` +
  `## Exact change\nApply persistent state handling for ${title} in the gate.\n` +
  `## Rejected alternatives\nManual client-only checks that callers could skip.\n` +
  `## Not covered\nUnrelated historical proposals and legacy pinned records.\n` +
  `## Undo / cost\nRevert the branch commit; zero paid APIs or external spend.\n`;

const draft = (title: string, extra = "") =>
  `# Proposal: ${title}\n\n## Recommendation\nUse persistent state for ${title}.\n\n${factualSections(title)}\n${summary()}${extra}`;

const DRAFTS: Record<string, Uint8Array> = {
  ready: Buffer.from(draft("Ready")),
  readyCrlf: Buffer.from(draft("Ready").replaceAll("\n", "\r\n")),
  readyLoneCr: Buffer.from(draft("Ready").replaceAll("\n", "\r")),
  readyBom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(draft("Ready"))]),
  readyMultiBom: Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
    Buffer.from(draft("Ready")),
  ]),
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
  fencedOnly: Buffer.from(draft("Fenced verdict decoy")),
  fencedThenAccept: Buffer.from(draft("Fenced decoy then real accept")),
  modelSwitch: Buffer.from(draft("Model switch")),
  crossProject: Buffer.from(draft("Cross project")),
  conflict: Buffer.from(draft("Conflict")),
  // Failed-retry & timestamp parity drafts (PROPOSAL-GATE-TS-PARITY.md §3)
  abortSupersededAccept: Buffer.from(draft("Abort superseded by accept")),
  abortSupersededCancelledReject: Buffer.from(draft("Cancelled superseded by reject")),
  abortSupersededInterruptedChanges: Buffer.from(draft("Interrupted superseded by changes")),
  abortSupersededRolledBackAccept: Buffer.from(draft("Rolled back superseded by accept")),
  abortSameFamilyRetry: Buffer.from(draft("Abort same family retry")),
  completedNoVerdictRetry: Buffer.from(draft("Completed no verdict then accept")),
  abortEqualTs: Buffer.from(draft("Abort equal timestamp")),
  abortLaterTs: Buffer.from(draft("Abort later timestamp")),
  abortBadTs: Buffer.from(draft("Abort bad timestamp")),
  unknownStatusRetry: Buffer.from(draft("Unknown crashed status then accept")),
  abortWithVerdictRetry: Buffer.from(draft("Abort with verdict then accept")),
  microsSupersededUtc: Buffer.from(draft("Microsecond superseded UTC")),
  microsSupersededOffset: Buffer.from(draft("Microsecond superseded offset")),
  abortInvalidCalendar: Buffer.from(draft("Abort invalid calendar")),
  abortStrictGrammar: Buffer.from(draft("Abort strict grammar")),
  // Lineage & cap drafts (PROPOSAL-GATE-TS-PARITY.md §4)
  splitPrior: Buffer.from(draft("Split prior")),
  postSplitPrior: Buffer.from(draft("Post cutoff split prior")),
  postSplitRevPrior: Buffer.from(draft("Post cutoff split reversed prior")),
  postSplitEqPrior: Buffer.from(draft("Post cutoff split equal prior")),
  postSplitNoTsPrior: Buffer.from(draft("Post cutoff split missing ts prior")),
  postR3R1: Buffer.from(draft("Post R3 round 1")),
  postR3R2: Buffer.from(draft("Post R3 round 2")),
  postSameHashTwoRejects: Buffer.from(draft("Post same hash two rejects")),
  postZeroCountAbortAndSame: Buffer.from(draft("Post abort and same family zero count")),
  preCapR1: Buffer.from(draft("Pre cap R1")),
  preCapR2: Buffer.from(draft("Pre cap R2")),
  preCapR3: Buffer.from(draft("Pre cap R3")),
  preCapR4: Buffer.from(draft("Pre cap R4")),
  preCapR5: Buffer.from(draft("Pre cap R5")),
  prePremiseR1: Buffer.from(draft("Pre premise R1")),
  prePremiseR2: Buffer.from(draft("Pre premise R2")),
  prePremiseMissing: Buffer.from(draft("Pre premise missing")),
  prePremisePresent: Buffer.from(draft("Pre premise present", `\n${premiseCheck()}`)),
  pathLineagePrior: Buffer.from(draft("Path lineage prior")),
  greekPathR1: Buffer.from(draft("Greek path R1")),
  greekPathR2: Buffer.from(draft("Greek path R2")),
  greekPathR3: Buffer.from(draft("Greek path R3")),
  // Structure & encoding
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
    `# P\n\n${factualSections("BOM space")}\n## Summary\n- You want: abcdefgh\ufeff\ufeff\n- Changes: also long enough here\n- Decision: also long enough here\n`,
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
  invalidCutoff: Buffer.from(draft("Invalid cutoff")),
  invalidCutoffNbsp: Buffer.from(draft("Invalid cutoff NBSP")),
  invalidCutoffEscapes: Buffer.from(draft("Invalid cutoff escapes")),
  invalidCutoffSingleQuote: Buffer.from(draft("Invalid cutoff single quote")),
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
  backtickFence: "Example:\n```\nVERDICT: ACCEPT\n```\nDone.",
  tildeFence: "Example:\n~~~\nVERDICT: ACCEPT\n~~~\nDone.",
  unclosedFence: "Example:\n```markdown\nVERDICT: ACCEPT\n",
  mismatchedFence: "Example:\n```\nVERDICT: REJECT\n~~~\nVERDICT: ACCEPT\n```\n",
  shorterCloseFence: "Example:\n````\nVERDICT: ACCEPT\n```\nVERDICT: REJECT\n````\n",
  fenceThenReal: "Example:\n```text\nVERDICT: REJECT\n```\nFinal:\nVERDICT: ACCEPT\n",
  fenceCrlf: "Example:\r\n```\r\nVERDICT: REJECT\r\n```\r\nVERDICT: ACCEPT\r\n",
  bomVerdict: "\ufeffVERDICT: ACCEPT\n",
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

const ISO_DATES: ReadonlyArray<string> = [
  "2026-12-10T18:00:00Z",
  "2026-12-10t18:00:00z",
  " 2026-12-10 18:00:00.000001Z\r\n",
  "2026-12-10T18:00:00.000002Z",
  "2026-12-10T11:00:00.000002-07:00",
  "2026-12-10T18:00:00.123456789Z",
  "2024-02-29T18:00:00Z",
  "0001-01-01T00:00:00Z",
  "9999-12-31T23:59:59.999999Z",
  // Invalid calendar / bounds
  "2026-02-30T18:00:00Z",
  "2026-02-29T18:00:00Z",
  "0001-01-01T00:00:00+05:00",
  "9999-12-31T23:59:59-05:00",
  "0000-01-01T00:00:00Z",
  // Strict grammar rejections (PROPOSAL-GATE-TS-PARITY.md §3.10)
  "2026-12-10T11:00:00.000002-0700",
  "2026-12-10T11:00:00.000002-07",
  "2026-12-10T18:01Z",
  "20261210T180001Z",
  "2026-12-10T24:00:00.0000001Z",
  "2026-12-10T24:00:00Z",
  "2026-12-10X18:00:01Z",
  "2026-W50-4T18:00:01Z",
  "٢٠٢٦-١٢-١٠T18:00:01Z",
  "2026-12-10T18:00:00",
  "2026-12-10T18:00:00+24:00",
  "2026-12-10T18:00:00+00:60",
  "",
  "   ",
];

const CANON_PATHS: ReadonlyArray<string | null> = [
  null,
  "",
  "   ",
  "`\"'  '`",
  "C:\\Users\\Junny\\Docs\\..\\Reports\\PROPOSAL.md",
  "c:/users/casey/reports/proposal.md",
  "`C:/Users/Junny/Reports/./PROPOSAL.md`",
  "'C:\\Users\\Junny\\Reports\\PROPOSAL.md'",
  '"C:/Users/Junny/Reports/a/b/..//PROPOSAL.md"',
  "C:/Users/Junny/Reports/",
  "C:/",
  "/",
  "./reports/../reports/proposal.md",
  "reports/sub/./draft.md/",
  "C:/reports/Οσ/Plan.md",
  "C:/REPORTS/ΟΣ/PLAN.MD",
  "C:/reports/Straße/Plan.md",
  "C:/REPORTS/STRASSE/PLAN.MD",
  "C:/reports/µ/Plan.md",
  "C:/REPORTS/Μ/PLAN.MD",
  "C:/reports/ſ/Plan.md",
];

const PARENT = "parent-thread";
const SWITCH_PARENT = "switch-parent";
const at = (minute: number, day = 10) =>
  `2026-12-${String(day).padStart(2, "0")}T18:${String(minute).padStart(2, "0")}:00Z`;
const postAt = (minute: number) => `2026-12-14T18:${String(minute).padStart(2, "0")}:00Z`;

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
  readonly requestedAt?: string | null;
  readonly completedAt?: string | null;
  readonly priorHash?: string;
  readonly proposalPath?: string;
}

function buildDb(sha: (name: string) => string, pathLineageResolvedPath: string) {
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
      id: "c-fenced-only",
      hash: sha("fencedOnly"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "Example:\n```\nVERDICT: ACCEPT\n```\n",
    },
    {
      id: "c-fenced-accept",
      hash: sha("fencedThenAccept"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "Example:\n~~~\nVERDICT: REJECT\n~~~\nVERDICT: ACCEPT\n",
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
    // Pre-cutoff in-lineage split
    {
      id: "c-split-prior",
      hash: sha("splitPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(10),
      completedAt: at(11),
    },
    {
      id: "c-split-now",
      hash: sha("split"),
      priorHash: sha("splitPrior"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(15),
      completedAt: at(16),
    },
    // Out-of-lineage split attempt
    {
      id: "c-out-of-lineage-split",
      hash: sha("outOfLineageSplit"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(15),
      completedAt: postAt(16),
    },
    // Round 1 parallel rejects (pre-cutoff)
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
    {
      id: "c-orphan",
      hash: sha("orphan"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      parent: "ghost-parent",
    },
    // 10 failed-retry & timestamp parity cases
    {
      id: "c-ab-1a",
      hash: sha("abortSupersededAccept"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-ab-1b",
      hash: sha("abortSupersededAccept"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-ab-2a",
      hash: sha("abortSupersededCancelledReject"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "cancelled",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-ab-2b",
      hash: sha("abortSupersededCancelledReject"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-ab-3a",
      hash: sha("abortSupersededInterruptedChanges"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "interrupted",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-ab-3b",
      hash: sha("abortSupersededInterruptedChanges"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT WITH CHANGES",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-ab-4a",
      hash: sha("abortSupersededRolledBackAccept"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "rolled_back",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-ab-4b",
      hash: sha("abortSupersededRolledBackAccept"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "done",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-ab-same-a",
      hash: sha("abortSameFamilyRetry"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-ab-same-b",
      hash: sha("abortSameFamilyRetry"),
      model: "claude-fable-5-2",
      provider: "claudeAgent_2",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-done-nv-a",
      hash: sha("completedNoVerdictRetry"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "No verdict line here.",
      created: postAt(10),
      requestedAt: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-done-nv-b",
      hash: sha("completedNoVerdictRetry"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-ab-eq-a",
      hash: sha("abortEqualTs"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: postAt(10),
      requestedAt: postAt(10),
      completedAt: postAt(12),
    },
    {
      id: "c-ab-eq-b",
      hash: sha("abortEqualTs"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(11),
      requestedAt: postAt(11),
      completedAt: postAt(12),
    },
    {
      id: "c-ab-later-a",
      hash: sha("abortLaterTs"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: postAt(15),
      requestedAt: postAt(15),
    },
    {
      id: "c-ab-later-b",
      hash: sha("abortLaterTs"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(11),
      requestedAt: postAt(11),
      completedAt: postAt(12),
    },
    {
      id: "c-ab-badts-a",
      hash: sha("abortBadTs"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: "2026-12-14T18:10:00",
      requestedAt: "2026-12-14T18:10:00",
    },
    {
      id: "c-ab-badts-b",
      hash: sha("abortBadTs"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-unk-a",
      hash: sha("unknownStatusRetry"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "crashed",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-unk-b",
      hash: sha("unknownStatusRetry"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-abv-a",
      hash: sha("abortWithVerdictRetry"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-abv-b",
      hash: sha("abortWithVerdictRetry"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-us-utc-a",
      hash: sha("microsSupersededUtc"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: "2026-12-14T18:00:00.000001Z",
      requestedAt: "2026-12-14T18:00:00.000001Z",
    },
    {
      id: "c-us-utc-b",
      hash: sha("microsSupersededUtc"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: "2026-12-14T18:00:00.000002Z",
      requestedAt: "2026-12-14T18:00:00.000002Z",
      completedAt: "2026-12-14T18:00:00.000002Z",
    },
    {
      id: "c-us-off-a",
      hash: sha("microsSupersededOffset"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: "2026-12-14T18:00:00.000001Z",
      requestedAt: "2026-12-14T18:00:00.000001Z",
    },
    {
      id: "c-us-off-b",
      hash: sha("microsSupersededOffset"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: "2026-12-14T11:00:00.000002-07:00",
      requestedAt: "2026-12-14T11:00:00.000002-07:00",
      completedAt: "2026-12-14T11:00:00.000002-07:00",
    },
    {
      id: "c-badcal-a",
      hash: sha("abortInvalidCalendar"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: "2026-02-30T18:00:00Z",
      requestedAt: "2026-02-30T18:00:00Z",
    },
    {
      id: "c-badcal-b",
      hash: sha("abortInvalidCalendar"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-badgram-a",
      hash: sha("abortStrictGrammar"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: "2026-12-14T11:00:00.000001-0700",
      requestedAt: "2026-12-14T11:00:00.000001-0700",
    },
    {
      id: "c-badgram-b",
      hash: sha("abortStrictGrammar"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    // Post-cutoff R2 chronological split -> SPLIT
    {
      id: "c-post-sp-1",
      hash: sha("postSplitPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT WITH CHANGES",
      created: postAt(10),
      requestedAt: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-post-sp-2",
      hash: sha("postSplitOk"),
      priorHash: sha("postSplitPrior"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(14),
      requestedAt: postAt(14),
      completedAt: postAt(15),
    },
    // Post-cutoff R2 reversed timestamps -> TWO_ROUND_CAP_REACHED
    {
      id: "c-post-rev-1",
      hash: sha("postSplitRevPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(20),
      requestedAt: postAt(20),
      completedAt: postAt(25),
    },
    {
      id: "c-post-rev-2",
      hash: sha("postSplitRev"),
      priorHash: sha("postSplitRevPrior"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(14),
      requestedAt: postAt(14),
      completedAt: postAt(15),
    },
    // Post-cutoff R2 equal timestamps -> TWO_ROUND_CAP_REACHED
    {
      id: "c-post-eq-1",
      hash: sha("postSplitEqPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      requestedAt: postAt(10),
      completedAt: postAt(15),
    },
    {
      id: "c-post-eq-2",
      hash: sha("postSplitEq"),
      priorHash: sha("postSplitEqPrior"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(15),
    },
    // Post-cutoff R2 missing timestamp -> TWO_ROUND_CAP_REACHED
    {
      id: "c-post-nots-1",
      hash: sha("postSplitNoTsPrior"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: "",
      requestedAt: null,
      completedAt: null,
    },
    {
      id: "c-post-nots-2",
      hash: sha("postSplitNoTs"),
      priorHash: sha("postSplitNoTsPrior"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(14),
      requestedAt: postAt(14),
      completedAt: postAt(15),
    },
    // Post-cutoff R3 even with Split positions -> TWO_ROUND_CAP_REACHED
    {
      id: "c-post-r3-1",
      hash: sha("postR3R1"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-post-r3-2",
      hash: sha("postR3R2"),
      priorHash: sha("postR3R1"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT WITH CHANGES",
      created: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-post-r3-3",
      hash: sha("postR3Split"),
      priorHash: sha("postR3R2"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(14),
      completedAt: postAt(15),
    },
    // Post-cutoff same-hash 2 rejections -> TWO_ROUND_CAP_REACHED
    {
      id: "c-post-sh-1",
      hash: sha("postSameHashTwoRejects"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-post-sh-2",
      hash: sha("postSameHashTwoRejects"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(12),
      completedAt: postAt(13),
    },
    // Post-cutoff superseded abort + same-family reject do not consume rounds
    {
      id: "c-post-zc-ab",
      hash: sha("postZeroCountAbortAndSame"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "failed",
      created: postAt(10),
      requestedAt: postAt(10),
    },
    {
      id: "c-post-zc-same",
      hash: sha("postZeroCountAbortAndSame"),
      model: "claude-fable-5-2",
      provider: "claudeAgent_2",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(11),
      requestedAt: postAt(11),
      completedAt: postAt(11),
    },
    {
      id: "c-post-zc-ok",
      hash: sha("postZeroCountAbortAndSame"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(12),
      requestedAt: postAt(12),
      completedAt: postAt(13),
    },
    // Pre-cutoff 5-round cap -> FIVE_ROUND_CAP_REACHED
    {
      id: "c-pre5-1",
      hash: sha("preCapR1"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(10),
      completedAt: at(11),
    },
    {
      id: "c-pre5-2",
      hash: sha("preCapR2"),
      priorHash: sha("preCapR1"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(12),
      completedAt: at(13),
    },
    {
      id: "c-pre5-3",
      hash: sha("preCapR3"),
      priorHash: sha("preCapR2"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(14),
      completedAt: at(15),
    },
    {
      id: "c-pre5-4",
      hash: sha("preCapR4"),
      priorHash: sha("preCapR3"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(16),
      completedAt: at(17),
    },
    {
      id: "c-pre5-5",
      hash: sha("preCapR5"),
      priorHash: sha("preCapR4"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(18),
      completedAt: at(19),
    },
    // Pre-cutoff Round-2 premise check: 2 prior rejects -> R3 accept without vs with Premise check
    {
      id: "c-prep-1",
      hash: sha("prePremiseR1"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: at(10),
      completedAt: at(11),
    },
    {
      id: "c-prep-2",
      hash: sha("prePremiseR2"),
      priorHash: sha("prePremiseR1"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT WITH CHANGES",
      created: at(12),
      completedAt: at(13),
    },
    {
      id: "c-prep-miss",
      hash: sha("prePremiseMissing"),
      priorHash: sha("prePremiseR2"),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: at(14),
      completedAt: at(15),
    },
    {
      id: "c-prep-ok",
      hash: sha("prePremisePresent"),
      priorHash: sha("prePremiseR2"),
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: at(16),
      completedAt: at(17),
    },
    // Lineage via PROPOSAL_PATH (mixed case, backslashes, dot segments)
    {
      id: "c-path-1",
      hash: sha("pathLineagePrior"),
      proposalPath: pathLineageResolvedPath.replaceAll("/", "\\").toUpperCase(),
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-path-2",
      hash: sha("pathLineageSplit"),
      proposalPath: pathLineageResolvedPath,
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(14),
      completedAt: postAt(15),
    },
    // Greek casefold-equivalent paths (Οσ vs ΟΣ) must connect post-cutoff lineage and block R3 approval
    {
      id: "c-greek-1",
      hash: sha("greekPathR1"),
      proposalPath: "C:/reports/Οσ/Plan.md",
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(10),
      completedAt: postAt(11),
    },
    {
      id: "c-greek-2",
      hash: sha("greekPathR2"),
      proposalPath: "C:/reports/Οσ/Plan.md",
      model: "gpt-6.2-astra",
      provider: "codex",
      status: "completed",
      reply: "VERDICT: REJECT",
      created: postAt(12),
      completedAt: postAt(13),
    },
    {
      id: "c-greek-3",
      hash: sha("greekPathR3"),
      proposalPath: "C:/REPORTS/ΟΣ/PLAN.MD",
      model: "gemini-4-neon",
      provider: "antigravity_jk10",
      status: "completed",
      reply: "VERDICT: ACCEPT",
      created: postAt(14),
      completedAt: postAt(15),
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
    const createdAt = child.created ?? at(10);
    threads.push({
      thread_id: tid,
      project_id: child.project ?? "t3-setup",
      payload_json: {
        createdAt,
        title: child.id,
        lineage: { parentThreadId: child.parent ?? PARENT, relationshipToParent: "subagent" },
      },
      provider_instance_id: child.provider,
      default_provider: child.provider,
      ...(child.id === "c-deleted" ? { deleted_at: at(20) } : {}),
    });
    const runPayload: Record<string, unknown> = {
      providerInstanceId: child.provider,
      modelSelection: { model: child.model },
    };
    if (child.requestedAt !== undefined) {
      if (child.requestedAt !== null) runPayload.requestedAt = child.requestedAt;
    } else if (createdAt) {
      runPayload.requestedAt = createdAt;
    }
    if (child.completedAt !== undefined && child.completedAt !== null) {
      runPayload.completedAt = child.completedAt;
    }
    runs.push({
      run_id: `${child.id}-run`,
      thread_id: tid,
      ordinal: 1,
      status: child.status,
      payload_json: runPayload,
    });
    const briefLines = [
      `PROPOSAL_SHA256: ${child.hash}`,
      `PROPOSAL_PATH: ${child.proposalPath ?? `C:/isolated/${child.id}.md`}`,
    ];
    if (child.priorHash !== undefined) briefLines.push(`PRIOR_PROPOSAL_SHA256: ${child.priorHash}`);
    briefLines.push("Review it.");
    messages.push({
      message_id: `${child.id}-brief`,
      thread_id: tid,
      run_id: `${child.id}-run`,
      role: "user",
      created_at: createdAt || at(10),
      payload_json: { text: briefLines.join("\n") },
    });
    if (child.reply !== undefined) {
      messages.push({
        message_id: `${child.id}-reply`,
        thread_id: tid,
        run_id: `${child.id}-run`,
        role: "assistant",
        created_at: child.completedAt ?? at(12),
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

/** Deterministic PRNG (Mulberry32) for reproducible Python-vs-TS differential fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.skipIf(!NodeFS.existsSync(GATE_SCRIPT))("ProposalGate matches proposal_gate.py", () => {
  it.effect(
    "matches hashes, structure checks, verdicts, timestamps, paths, families and every gate line",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-parity-"));
        const baseDrafts: Record<string, DraftSpec> = {};
        for (const [name, bytes] of Object.entries(DRAFTS)) {
          if (name === "invalidCutoff") {
            baseDrafts[name] = { b64: bytesB64(bytes), capCutoff: "not-a-valid-iso-date" };
          } else if (name === "invalidCutoffNbsp") {
            baseDrafts[name] = { b64: bytesB64(bytes), capCutoff: "\u00a02026-12-12T20:00:00Z" };
          } else if (name === "invalidCutoffEscapes") {
            baseDrafts[name] = {
              b64: bytesB64(bytes),
              capCutoff: "\x00\x0b\x0c\x7f\u0085\u200b\u2028'\u{1f600}\u{e0001}",
            };
          } else if (name === "invalidCutoffSingleQuote") {
            baseDrafts[name] = { b64: bytesB64(bytes), capCutoff: "it's-bad" };
          } else {
            baseDrafts[name] = bytesB64(bytes);
          }
        }
        const pass1 = runPython({ db: null, drafts: baseDrafts }, work);
        const sha = (name: string) => {
          const value = pass1.drafts[name]?.sha256 ?? splitHashes[name];
          if (value === undefined) throw new Error(`no hash for ${name}`);
          return value;
        };
        const splitPriorSha = pass1.drafts.splitPrior!.sha256!;
        const postSplitPriorSha = pass1.drafts.postSplitPrior!.sha256!;
        const postSplitRevPriorSha = pass1.drafts.postSplitRevPrior!.sha256!;
        const postSplitEqPriorSha = pass1.drafts.postSplitEqPrior!.sha256!;
        const postSplitNoTsPriorSha = pass1.drafts.postSplitNoTsPrior!.sha256!;
        const postR3R1Sha = pass1.drafts.postR3R1!.sha256!;
        const pathLineagePriorSha = pass1.drafts.pathLineagePrior!.sha256!;

        const extraDrafts: Record<string, DraftSpec> = {
          split: b64(
            draft(
              "Split",
              `\n## Split positions\nRound 1 (${splitPriorSha.toUpperCase()}) was rejected by Gemini; Codex disagrees in round 2.\n`,
            ),
          ),
          outOfLineageSplit: b64(
            draft(
              "Out of lineage split",
              `\n## Split positions\nRound 1 (${splitPriorSha}) was rejected, but not connected to this draft.\n`,
            ),
          ),
          postSplitOk: b64(
            draft(
              "Post split ok",
              `\n## Split positions\nRound 1 (${postSplitPriorSha}) asked for changes; round 2 rejected.\n`,
            ),
          ),
          postSplitRev: b64(
            draft(
              "Post split reversed",
              `\n## Split positions\nRound 1 (${postSplitRevPriorSha}) rejected after round 2.\n`,
            ),
          ),
          postSplitEq: b64(
            draft(
              "Post split equal",
              `\n## Split positions\nRound 1 (${postSplitEqPriorSha}) rejected at the same timestamp.\n`,
            ),
          ),
          postSplitNoTs: b64(
            draft(
              "Post split no ts",
              `\n## Split positions\nRound 1 (${postSplitNoTsPriorSha}) lacked a timestamp.\n`,
            ),
          ),
          postR3Split: b64(
            draft(
              "Post R3 split",
              `\n## Split positions\nRound 1 (${postR3R1Sha}) and round 2 disagreed, now round 3.\n`,
            ),
          ),
          pathLineageSplit: {
            b64: b64(
              draft(
                "Path lineage split",
                `\n## Split positions\nPrior draft at same path (${pathLineagePriorSha}) was rejected in R1.\n`,
              ),
            ),
            pathName: "lineage/shared-proposal.md",
          },
          round1Rejects: b64(
            draft(
              "Round one",
              `\n## Split positions\nBoth reviewers rejected ${"0".repeat(64)} in parallel.\n`,
            ),
          ),
          shaAdjacentUnicode: b64(
            draft(
              "Adjacent",
              `\n## Split positions\nCited éé${splitPriorSha}é and _${splitPriorSha} only.\n`,
            ),
          ),
        };
        const pass1b = runPython({ db: null, drafts: extraDrafts }, work);
        const splitHashes: Record<string, string> = Object.fromEntries(
          Object.entries(pass1b.drafts).map(([name, value]) => [name, value.sha256!]),
        );
        const allDrafts: Record<string, DraftSpec> = { ...baseDrafts, ...extraDrafts };
        const runDirPath = NodePath.join(work, "final-run");
        const pathLineageResolvedPath = NodePath.resolve(
          runDirPath,
          "lineage",
          "shared-proposal.md",
        );

        const db = buildDb(
          (name) => (name === "shaAdjacentUnicode" ? splitHashes.shaAdjacentUnicode! : sha(name)),
          pathLineageResolvedPath,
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
            payload_json: {
              text: `PROPOSAL_SHA256: ${splitHashes.shaAdjacentUnicode}\nPRIOR_PROPOSAL_SHA256: ${splitPriorSha}`,
            },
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

        const specPath = NodePath.join(work, "final-spec.json");
        NodeFS.writeFileSync(
          specPath,
          JSON.stringify({
            db,
            drafts: allDrafts,
            verdicts: VERDICT_TEXTS,
            families: FAMILIES,
            isoDates: ISO_DATES,
            canonPaths: CANON_PATHS,
          }),
          "utf8",
        );
        const python = parsePython(
          NodeChildProcess.execFileSync(
            "py",
            ["-I", "-B", "-X", "utf8", HARNESS, STORE, specPath, runDirPath],
            { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
          ),
        );

        const results = yield* withFixtureDb(python.dbPath, (sql) =>
          Effect.forEach(Object.entries(allDrafts), ([name, spec]) => {
            const encoded = typeof spec === "string" ? spec : spec.b64;
            const capCutoff = typeof spec === "string" ? undefined : spec.capCutoff;
            const draftPath = python.drafts[name]?.draftPath;
            return ProposalGate.checkDraftBytes(
              Buffer.from(encoded, "base64"),
              ProposalGate.sqlReviewLookup(sql),
              {
                ...(draftPath === undefined ? {} : { draftPath }),
                ...(capCutoff === undefined ? {} : { capCutoff }),
              },
            ).pipe(Effect.map((result) => [name, result] as const));
          }),
        );

        const expectedCodes: Record<string, ProposalGate.GateCode> = {
          ready: "READY",
          readyCrlf: "READY",
          readyLoneCr: "READY",
          readyBom: "READY",
          readyMultiBom: "READY",
          readyWithHistory: "READY",
          noReview: "NO_REVIEW",
          sameFamily: "SAME_FAMILY",
          ag3pClaude: "SAME_FAMILY",
          running: "REVIEW_RUNNING",
          missingVerdict: "MISSING_VERDICT_LINE",
          crashed: "MISSING_VERDICT_LINE",
          rejected: "REVIEW_REJECTED",
          changes: "CHANGES_NEED_CONFIRMATION",
          replyCrlf: "READY",
          fencedOnly: "MISSING_VERDICT_LINE",
          fencedThenAccept: "READY",
          modelSwitch: "SAME_FAMILY",
          crossProject: "READY",
          conflict: "REVIEW_REJECTED",
          abortSupersededAccept: "READY",
          abortSupersededCancelledReject: "REVIEW_REJECTED",
          abortSupersededInterruptedChanges: "CHANGES_NEED_CONFIRMATION",
          abortSupersededRolledBackAccept: "READY",
          abortSameFamilyRetry: "MISSING_VERDICT_LINE",
          completedNoVerdictRetry: "MISSING_VERDICT_LINE",
          abortEqualTs: "MISSING_VERDICT_LINE",
          abortLaterTs: "MISSING_VERDICT_LINE",
          abortBadTs: "MISSING_VERDICT_LINE",
          unknownStatusRetry: "MISSING_VERDICT_LINE",
          abortWithVerdictRetry: "MISSING_VERDICT_LINE",
          microsSupersededUtc: "READY",
          microsSupersededOffset: "READY",
          abortInvalidCalendar: "MISSING_VERDICT_LINE",
          abortStrictGrammar: "MISSING_VERDICT_LINE",
          split: "SPLIT",
          outOfLineageSplit: "REVIEW_REJECTED",
          postSplitOk: "SPLIT",
          postSplitRev: "TWO_ROUND_CAP_REACHED",
          postSplitEq: "TWO_ROUND_CAP_REACHED",
          postSplitNoTs: "TWO_ROUND_CAP_REACHED",
          postR3Split: "TWO_ROUND_CAP_REACHED",
          postSameHashTwoRejects: "TWO_ROUND_CAP_REACHED",
          postZeroCountAbortAndSame: "READY",
          preCapR5: "FIVE_ROUND_CAP_REACHED",
          prePremiseMissing: "PREMISE_CHECK_REQUIRED",
          prePremisePresent: "READY",
          pathLineageSplit: "SPLIT",
          greekPathR3: "TWO_ROUND_CAP_REACHED",
          round1Rejects: "REVIEW_REJECTED",
          shaAdjacentUnicode: "REVIEW_REJECTED",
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
          invalidCutoff: "INVALID_CAP_CUTOFF",
          invalidCutoffNbsp: "INVALID_CAP_CUTOFF",
          invalidCutoffEscapes: "INVALID_CAP_CUTOFF",
          invalidCutoffSingleQuote: "INVALID_CAP_CUTOFF",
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
          if (expected !== undefined) assert.strictEqual(ts.code, expected, `${name}: code`);
        }

        // Leading UTF-8 BOMs strip identically to un-BOM'd drafts; CRLF & Review History match too.
        assert.strictEqual(python.drafts.readyBom!.sha256, python.drafts.ready!.sha256);
        assert.strictEqual(python.drafts.readyMultiBom!.sha256, python.drafts.ready!.sha256);
        assert.strictEqual(python.drafts.readyCrlf!.sha256, python.drafts.ready!.sha256);
        assert.strictEqual(python.drafts.readyWithHistory!.sha256, python.drafts.ready!.sha256);
        // Aborted verdictless child emits retry-on-same-hash message.
        assert.include(python.drafts.crashed!.out!, "Aborted/failed review(s)");
        // READY and SPLIT include CHAT_REPLY_REMINDER.
        assert.include(python.drafts.ready!.out!, ProposalGate.CHAT_REPLY_REMINDER);
        assert.include(python.drafts.postSplitOk!.out!, ProposalGate.CHAT_REPLY_REMINDER);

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
        ISO_DATES.forEach((raw, index) => {
          const tsUs = ProposalGate.parseIsoUtcMicros(raw);
          const pyUs = python.isoDates[index];
          assert.strictEqual(
            tsUs === null ? null : Number(tsUs),
            pyUs,
            `isoDate[${index}] ${JSON.stringify(raw)}`,
          );
        });
        CANON_PATHS.forEach((raw, index) => {
          assert.strictEqual(
            ProposalGate.canonicalPathKey(raw),
            python.canonPaths[index],
            `canonPath[${index}] ${JSON.stringify(raw)}`,
          );
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches live proposal_gate.py across 520 deterministic seeded differential fuzz cases",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-fuzz-"));
        const rand = mulberry32(0x20261214);
        const pick = <T>(arr: ReadonlyArray<T>): T => arr[Math.floor(rand() * arr.length)]!;
        const FUZZ_COUNT = 520;

        const fuzzDrafts: Record<string, DraftSpec> = {};
        const fuzzVerdicts: Record<string, string> = {};
        const fuzzIsoDates: Array<string> = [];
        const fuzzCanonPaths: Array<string | null> = [];

        const threads: Array<Record<string, unknown>> = [
          {
            thread_id: PARENT,
            project_id: "t3-setup",
            payload_json: { createdAt: at(0), title: "Fuzz Parent" },
            provider_instance_id: "claudeAgent_2",
            default_provider: "claudeAgent",
          },
        ];
        const runs: Array<Record<string, unknown>> = [
          {
            run_id: "fuzz-parent-run",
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
        ];
        const messages: Array<Record<string, unknown>> = [];

        const lineEndings = ["\n", "\r\n", "\r"] as const;
        const bomPrefixes = ["", "\ufeff", "\ufeff\ufeff"] as const;
        const statuses = [
          "completed",
          "done",
          "running",
          "failed",
          "cancelled",
          "interrupted",
          "rolled_back",
          "crashed",
        ] as const;
        const reviewers = [
          { provider: "antigravity_jk10", model: "gemini-4-neon" },
          { provider: "codex", model: "gpt-6.3-astra" },
          { provider: "claudeAgent_2", model: "claude-opus-5-5" },
          { provider: "antigravity_jk10", model: "claude-sonnet-5-5" },
        ] as const;
        const replies = [
          "Looks good.\nVERDICT: ACCEPT",
          "Please fix.\r\n**VERDICT: ACCEPT WITH CHANGES**\r\n",
          "No.\nVERDICT: REJECT\n",
          "Example:\n```\nVERDICT: ACCEPT\n```\n",
          "Example:\n~~~\nVERDICT: REJECT\n~~~\nVERDICT: ACCEPT\n",
          "Unclosed:\n```\nVERDICT: ACCEPT\n",
          "No standalone line at all.",
          "VERDICT: REJECT\nChanged my mind.\r\nVERDICT: ACCEPT\r\n",
          "",
        ] as const;

        for (let i = 0; i < FUZZ_COUNT; i++) {
          const eol = pick(lineEndings);
          const bom = pick(bomPrefixes);
          const wantVariants = [
            `Fuzz case ${i}: keep threads moving without silent stops.`,
            "short",
            `abcdefgh\ufeff\ufeff`,
            `abcdefgh\u0085\u0085\u001c`,
            "😀😀😀😀😀😀",
          ];
          const want = i % 11 === 0 ? pick(wantVariants) : wantVariants[0]!;
          const includeSummary = i % 17 !== 0;
          const headingAfterHistory = i % 23 === 0;
          const includeSplit = i % 4 === 0;
          const includePremise = i % 7 === 0;
          const priorSha = NodeCrypto.createHash("sha256").update(`fuzz-prior-${i}`).digest("hex");

          let body = `# Proposal: Fuzz ${i}\n\n## Details\nBody for case ${i}.\n\n`;
          if (includeSummary) {
            const decLabel =
              i % 19 === 0
                ? "DEC\u0130S\u0130ON"
                : i % 29 === 0
                  ? "Dec\u0131s\u0131on"
                  : "Decision";
            body += `## Summary\n- **You want:** ${want}\n- **Changes:** Deterministic fuzz check ${i} across Python and TS.\n- **${decLabel}:** Approve fuzz case ${i} after review.\n`;
          }
          if (includePremise) {
            const premHead = i % 14 === 0 ? "## Prem\u0131se check" : "## Premise check";
            const altLabel = i % 21 === 0 ? "Alternat\u0131ve" : "Alternative";
            const whyLabel = i % 28 === 0 ? "Why stay/p\u0131vot" : "Why stay/pivot";
            body +=
              `\n${premHead}\n` +
              "- **Assumed:** The retry loop could be patched without changing the underlying state model.\n" +
              `- **${altLabel}:** Replace the ad-hoc flag with an explicit state transition table.\n` +
              `- **${whyLabel}:** Pivot to the state table so duplicate transitions are unrepresentable.\n`;
          }
          if (includeSplit) {
            const cited = i % 8 === 0 ? priorSha.toUpperCase() : priorSha;
            const decoratedCited = i % 12 === 0 ? `\u0345${cited}\u0345` : cited;
            if (i % 16 === 0) {
              body +=
                `\n## SPL\u0130T POS\u0130T\u0130ONS\nFirst Turkish split heading with no prior hash cited at all.\n` +
                `\n## Split positions\nRound 1 (${decoratedCited}) and round 2 disagreed on approach ${i}.\n`;
            } else {
              body += `\n## Split positions\nRound 1 (${decoratedCited}) and round 2 disagreed on approach ${i}.\n`;
            }
          }
          if (headingAfterHistory) {
            body += `\n## Review History\n- r1\n\n## Extra Heading\nNope.\n`;
          } else if (i % 5 === 0) {
            body += `\n## Review History\n- r1 note\n`;
          }

          const rawText = bom + body.replaceAll("\n", eol);
          const rawBytes = Buffer.from(rawText, "utf8");
          const curSha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(rawText).body);
          const name = `f${i}`;
          fuzzDrafts[name] =
            i % 41 === 0
              ? { b64: bytesB64(rawBytes), capCutoff: "bad-cutoff" }
              : bytesB64(rawBytes);

          // Build 0..3 review records per fuzz draft across pre/post cutoff & lineage
          const preCutoff = i % 3 === 0;
          const day = preCutoff ? 10 : 14;
          const linkPrior = includeSplit && i % 6 !== 0;
          if (linkPrior) {
            const ptid = `thread:delegated-task:fp-${i}`;
            const pMin = 10 + (i % 5);
            const pTs = `2026-12-${String(day).padStart(2, "0")}T18:${String(pMin).padStart(2, "0")}:00.000001Z`;
            const pRev = pick(reviewers);
            threads.push({
              thread_id: ptid,
              project_id: "t3-setup",
              payload_json: {
                createdAt: pTs,
                title: `fp-${i}`,
                lineage: { parentThreadId: PARENT, relationshipToParent: "subagent" },
              },
              provider_instance_id: pRev.provider,
              default_provider: pRev.provider,
            });
            runs.push({
              run_id: `fp-${i}-run`,
              thread_id: ptid,
              ordinal: 1,
              status: "completed",
              payload_json: {
                providerInstanceId: pRev.provider,
                requestedAt: pTs,
                completedAt: pTs,
                modelSelection: { model: pRev.model },
              },
            });
            messages.push(
              {
                message_id: `fp-${i}-brief`,
                thread_id: ptid,
                run_id: `fp-${i}-run`,
                role: "user",
                created_at: pTs,
                payload_json: {
                  text: `PROPOSAL_SHA256: ${priorSha}\nPROPOSAL_PATH: C:/fuzz/${i}-prior.md`,
                },
              },
              {
                message_id: `fp-${i}-reply`,
                thread_id: ptid,
                run_id: `fp-${i}-run`,
                role: "assistant",
                created_at: pTs,
                payload_json: {
                  text: pick([
                    "VERDICT: REJECT",
                    "VERDICT: ACCEPT WITH CHANGES",
                    "VERDICT: ACCEPT",
                  ]),
                },
              },
            );
          }

          const reviewCount = i % 9 === 0 ? 0 : 1 + (i % 3);
          for (let r = 0; r < reviewCount; r++) {
            const tid = `thread:delegated-task:fc-${i}-${r}`;
            const rev = pick(reviewers);
            const status = pick(statuses);
            const reply = pick(replies);
            const min = 12 + ((i + r * 3) % 30);
            const micro = String(1 + r * 2).padStart(6, "0");
            const created = `2026-12-${String(day).padStart(2, "0")}T18:${String(min).padStart(2, "0")}:00.${micro}Z`;
            const completed =
              status === "completed" || status === "done"
                ? `2026-12-${String(day).padStart(2, "0")}T18:${String(min + (r % 2)).padStart(2, "0")}:01.${micro}Z`
                : undefined;
            threads.push({
              thread_id: tid,
              project_id: "t3-setup",
              payload_json: {
                createdAt: created,
                title: `fc-${i}-${r}`,
                lineage: { parentThreadId: PARENT, relationshipToParent: "subagent" },
              },
              provider_instance_id: rev.provider,
              default_provider: rev.provider,
            });
            runs.push({
              run_id: `fc-${i}-${r}-run`,
              thread_id: tid,
              ordinal: 1,
              status,
              payload_json: {
                providerInstanceId: rev.provider,
                requestedAt: created,
                ...(completed === undefined ? {} : { completedAt: completed }),
                modelSelection: { model: rev.model },
              },
            });
            const priorHeader =
              i % 10 === 0
                ? "PR\u0130OR_PROPOSAL_SHA256"
                : i % 15 === 0
                  ? "PR\u0131OR_PROPOSAL_SHA256"
                  : "PRIOR_PROPOSAL_SHA256";
            const fuzzPropPath =
              i % 13 === 0
                ? `C:/fuzz/sep\u2028case_${i}\u2029.md`
                : i % 17 === 1
                  ? `\\\\?\\UNC\\server\\share${i}\\..\\b`
                  : `C:/fuzz/${i}.md`;
            const briefText = [
              `PROPOSAL_SHA256: ${curSha}`,
              `PROPOSAL_PATH: ${fuzzPropPath}`,
              ...(linkPrior ? [`${priorHeader}: ${priorSha}`] : []),
            ].join("\n");
            messages.push({
              message_id: `fc-${i}-${r}-brief`,
              thread_id: tid,
              run_id: `fc-${i}-${r}-run`,
              role: "user",
              created_at: created,
              payload_json: { text: briefText },
            });
            if (reply.length > 0) {
              messages.push({
                message_id: `fc-${i}-${r}-reply`,
                thread_id: tid,
                run_id: `fc-${i}-${r}-run`,
                role: "assistant",
                created_at: completed ?? created,
                payload_json: { text: reply },
              });
            }
          }

          // Also fuzz verdicts, ISO timestamps, and canonical paths
          fuzzVerdicts[name] = `${pick(bomPrefixes)}${pick(replies)}`.replaceAll("\n", eol);
          const year = pick(["2026", "2024", "0001", "9999", "2025"]);
          const month = pick(["01", "02", "12", "13"]);
          const dd = pick(["01", "28", "29", "30", "31"]);
          const hh = pick(["00", "11", "23", "24"]);
          const sep = pick(["T", "t", " ", "X"]);
          const tz = pick(["Z", "z", "-07:00", "+05:30", "-0700", "-07", ""]);
          const frac = pick(["", ".1", ".000001", ".123456789"]);
          fuzzIsoDates.push(`${year}-${month}-${dd}${sep}${hh}:05:09${frac}${tz}`);
          const pRoot = pick([
            "C:\\Users\\Junny",
            "c:/users/casey",
            "./rel",
            "",
            "C:",
            "///a/b/c/",
            "\\\\?\\UNC\\server\\share\\..",
            "\\\\?\\UNC\\server\\share\\..\\..",
            "\\\\?\\UNC\\server\\share\\a\\..",
          ]);
          const pMid = pick(["\\A\\..\\B\\.", "/a/./b//", "/sub/", "/x\u2028y/../"]);
          const pWrap = pick(["", "`", "'", '"']);
          fuzzCanonPaths.push(i % 20 === 0 ? pRoot : `${pWrap}${pRoot}${pMid}File_${i}.md${pWrap}`);
        }

        const db = {
          orchestration_v2_projection_threads: threads,
          orchestration_v2_projection_runs: runs,
          orchestration_v2_projection_messages: messages,
        };
        const python = runPython(
          {
            db,
            drafts: fuzzDrafts,
            verdicts: fuzzVerdicts,
            isoDates: fuzzIsoDates,
            canonPaths: fuzzCanonPaths,
          },
          work,
        );

        let compared = 0;
        yield* withFixtureDb(python.dbPath, (sql) =>
          Effect.gen(function* () {
            const lookup = ProposalGate.sqlReviewLookup(sql);
            for (const [name, spec] of Object.entries(fuzzDrafts)) {
              const encoded = typeof spec === "string" ? spec : spec.b64;
              const capCutoff = typeof spec === "string" ? undefined : spec.capCutoff;
              const py = python.drafts[name]!;
              let reviews: ReadonlyArray<ProposalGate.ReviewRecord> = [];
              const ts = yield* ProposalGate.checkDraftBytes(
                Buffer.from(encoded, "base64"),
                (reviewed) =>
                  lookup(reviewed).pipe(
                    Effect.tap((records) => Effect.sync(() => void (reviews = records))),
                  ),
                {
                  ...(py.draftPath === undefined ? {} : { draftPath: py.draftPath }),
                  ...(capCutoff === undefined ? {} : { capCutoff }),
                },
              );
              assert.strictEqual(ts.sha256, py.sha256, `fuzz ${name}: sha256`);
              assert.strictEqual(ts.splitError, py.splitError, `fuzz ${name}: splitError`);
              assert.strictEqual(ts.summaryOk, py.summaryOk, `fuzz ${name}: summaryOk`);
              assert.strictEqual(
                ts.summaryMessage,
                py.summaryMessage,
                `fuzz ${name}: summaryMessage`,
              );
              // ROADMAP V3 Override 6: JeonGu supersedes same-family no-verdict runs when a cross-family verdict exists.
              const hasCrossVerdict = reviews.some(
                (r) =>
                  r.userText?.includes(`PROPOSAL_SHA256: ${ts.sha256}`) &&
                  ProposalGate.isCrossFamily(r) &&
                  ProposalGate.parseVerdict(r.assistantText) !== null,
              );
              if (!(py.out?.startsWith("BLOCKED: MISSING_VERDICT_LINE") && hasCrossVerdict)) {
                assert.strictEqual(ts.exitCode, py.rc, `fuzz ${name}: exitCode`);
                assert.strictEqual(ts.line, py.out, `fuzz ${name}: gate line`);
              }
              compared += 1;
            }
          }),
        );
        assert.isAtLeast(compared, 500);

        for (const [name, text] of Object.entries(fuzzVerdicts)) {
          assert.strictEqual(
            ProposalGate.parseVerdict(text),
            python.verdicts[name],
            `fuzz verdict ${name}`,
          );
        }
        fuzzIsoDates.forEach((raw, idx) => {
          const tsUs = ProposalGate.parseIsoUtcMicros(raw);
          assert.strictEqual(
            tsUs === null ? null : Number(tsUs),
            python.isoDates[idx],
            `fuzz iso[${idx}] ${raw}`,
          );
        });
        fuzzCanonPaths.forEach((raw, idx) => {
          assert.strictEqual(
            ProposalGate.canonicalPathKey(raw),
            python.canonPaths[idx],
            `fuzz path[${idx}] ${raw}`,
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
        const result = yield* ProposalGate.checkDraftBytes(
          Buffer.from(draft("Ready")),
          (reviewed) =>
            withFixtureDb(dbPath, (sql) => ProposalGate.sqlReviewLookup(sql)(reviewed)).pipe(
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

  it.effect(
    "rejects behavioral mismatch on mutated Python while live unmodified store agrees byte-for-byte",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-pin-neg-"));
        const mutatedStore = NodePath.join(work, "mutated-store");
        const mutatedGateDir = NodePath.join(mutatedStore, "t3-setup", "proposal-gate");
        NodeFS.mkdirSync(mutatedGateDir, { recursive: true });

        const liveGateSrc = NodeFS.readFileSync(GATE_SCRIPT, "utf8");
        const needle = "MAX_PROPOSAL_REJECTED_ROUNDS = 2";
        assert.include(liveGateSrc, needle);
        const mutatedGatePath = NodePath.join(mutatedGateDir, "proposal_gate.py");
        NodeFS.writeFileSync(
          mutatedGatePath,
          liveGateSrc.replace(needle, "MAX_PROPOSAL_REJECTED_ROUNDS = 3"),
          "utf8",
        );
        NodeFS.copyFileSync(
          NodePath.join(STORE, "t3_registry.py"),
          NodePath.join(mutatedStore, "t3_registry.py"),
        );

        // Step 1: Confirm the mutated Python copy differs in SHA-256 from live proposal_gate.py
        // while t3_registry.py remains byte-identical.
        const liveGateHash = sha256File(GATE_SCRIPT);
        const liveRegistryHash = sha256File(NodePath.join(STORE, "t3_registry.py"));
        assert.notStrictEqual(sha256File(mutatedGatePath), liveGateHash);
        assert.strictEqual(
          sha256File(NodePath.join(mutatedStore, "t3_registry.py")),
          liveRegistryHash,
        );

        // Step 2: Build a post-cutoff R3 draft where 2 prior rejections exist and R3 is ACCEPTED.
        const r1Text = draft("Pin neg R1");
        const r2Text = draft("Pin neg R2");
        const r3Text = draft("Pin neg R3");
        const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1Text).body);
        const r2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r2Text).body);
        const r3Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r3Text).body);
        const db = buildMinimalDb([
          {
            id: "pn-1",
            hash: r1Sha,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(10),
            completedAt: postAt(11),
          },
          {
            id: "pn-2",
            hash: r2Sha,
            priorHash: r1Sha,
            model: "gpt-6.3-astra",
            provider: "codex",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(12),
            completedAt: postAt(13),
          },
          {
            id: "pn-3",
            hash: r3Sha,
            priorHash: r2Sha,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
            created: postAt(14),
            completedAt: postAt(15),
          },
        ]);

        const pyMutated = runPython({ db, drafts: { r3: b64(r3Text) } }, work, mutatedStore);
        const pyLive = runPython({ db, drafts: { r3: b64(r3Text) } }, work, STORE);

        const tsResult = yield* withFixtureDb(pyLive.dbPath, (sql) =>
          ProposalGate.checkDraftBytes(
            Buffer.from(r3Text, "utf8"),
            ProposalGate.sqlReviewLookup(sql),
            { draftPath: pyLive.drafts.r3!.draftPath },
          ),
        );

        // Negative control: matching updated pins pass hash check, but differential comparison catches drift.
        assert.strictEqual(pyMutated.drafts.r3!.rc, 0);
        assert.isTrue(pyMutated.drafts.r3!.out!.startsWith("GATE_STAMP: READY"));
        assert.strictEqual(tsResult.code, "TWO_ROUND_CAP_REACHED");
        assert.notStrictEqual(tsResult.exitCode, pyMutated.drafts.r3!.rc);
        assert.notStrictEqual(tsResult.line, pyMutated.drafts.r3!.out);

        // Passing control: live unmodified store agrees byte-for-byte with ProposalGate.ts.
        assert.strictEqual(tsResult.exitCode, pyLive.drafts.r3!.rc);
        assert.strictEqual(tsResult.line, pyLive.drafts.r3!.out);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("matches Python production regexes across all 1,112,064 Unicode scalars", () => {
    const patterns = ProposalGate.PROPOSAL_GATE_PATTERNS;
    assert.isDefined(patterns, "PROPOSAL_GATE_PATTERNS must be exported from ProposalGate.ts");
    assert.notInclude(
      patterns.SHA64_RE.flags,
      "i",
      "SHA64_RE must omit /i to prevent U+0345 expansion",
    );
    assert.include(
      patterns.PROPOSAL_PATH_LINE_RE.flags,
      "s",
      "PROPOSAL_PATH_LINE_RE must include /s",
    );

    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-regex-1m-"));
    const py = runPython({ db: null, regexScans: true }, work).regexScans!;
    assert.strictEqual(py.scalarCount, 1_112_064);

    const hex64 = "a".repeat(64);
    const hex63 = "a".repeat(63);
    const sha64Prefix: Array<number> = [];
    const sha64Suffix: Array<number> = [];
    const pathDot: Array<number> = [];
    const labelDot: Array<number> = [];
    const priorShaI: Array<number> = [];
    const proposalShaS: Array<number> = [];
    const proposalPathS: Array<number> = [];
    const proposalShaHex: Array<number> = [];
    const priorShaHex: Array<number> = [];
    const headingSummaryS: Array<number> = [];
    const headingInMyOwnWordsI: Array<number> = [];
    const headingSplitI: Array<number> = [];
    const headingPremiseI: Array<number> = [];
    const headingPremiseK: Array<number> = [];
    const labelDecisionI: Array<number> = [];
    const labelAlternativeI: Array<number> = [];
    const labelWhyStayPivotI: Array<number> = [];
    const labelChangesS: Array<number> = [];
    const labelAssumedS: Array<number> = [];
    const labelYouWantA: Array<number> = [];

    const shaRe = patterns.SHA64_RE;
    const priorRe = patterns.PRIOR_PROPOSAL_SHA_LINE_RE;
    const propShaRe = patterns.PROPOSAL_SHA_LINE_RE;
    const pathRe = patterns.PROPOSAL_PATH_LINE_RE;
    const hSummary = patterns.HEADING_LINES.Summary!;
    const hOld = patterns.HEADING_LINES["In my own words"]!;
    const hSplit = patterns.HEADING_LINES["Split positions"]!;
    const hPremise = patterns.HEADING_LINES["Premise check"]!;
    const lDecision = patterns.LABEL_LINES.Decision!;
    const lAlternative = patterns.LABEL_LINES.Alternative!;
    const lWhy = patterns.LABEL_LINES["Why stay/pivot"]!;
    const lChanges = patterns.LABEL_LINES.Changes!;
    const lAssumed = patterns.LABEL_LINES.Assumed!;
    const lYouWant = patterns.LABEL_LINES["You want"]!;

    let scanned = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      scanned += 1;
      const ch = String.fromCodePoint(cp);

      shaRe.lastIndex = 0;
      if (shaRe.test(`${ch}${hex64}`)) sha64Prefix.push(cp);
      shaRe.lastIndex = 0;
      if (shaRe.test(`${hex64}${ch}`)) sha64Suffix.push(cp);

      if (cp !== 0x0a) {
        const pm = pathRe.exec(`PROPOSAL_PATH: a${ch}b`);
        if (pm !== null && pm[1] === `a${ch}b`) pathDot.push(cp);
        if (lDecision.test(`- Decision: aaaaaaaaaa${ch}bbbbbbbbbb`)) labelDot.push(cp);
      }
      if (priorRe.test(`PR${ch}OR_PROPOSAL_SHA256: ${hex64}`)) priorShaI.push(cp);
      if (propShaRe.test(`PROPO${ch}AL_SHA256: ${hex64}`)) proposalShaS.push(cp);
      if (pathRe.test(`PROPO${ch}AL_PATH: C:/x.md`)) proposalPathS.push(cp);
      if (propShaRe.test(`PROPOSAL_SHA256: ${ch}${hex63}`)) proposalShaHex.push(cp);
      if (priorRe.test(`PRIOR_PROPOSAL_SHA256: ${ch}${hex63}`)) priorShaHex.push(cp);
      if (hSummary.test(`## ${ch}ummary`)) headingSummaryS.push(cp);
      if (hOld.test(`## ${ch}n my own words`)) headingInMyOwnWordsI.push(cp);
      if (hSplit.test(`## Spl${ch}t positions`)) headingSplitI.push(cp);
      if (hPremise.test(`## Prem${ch}se check`)) headingPremiseI.push(cp);
      if (hPremise.test(`## Premise chec${ch}`)) headingPremiseK.push(cp);
      if (lDecision.test(`- Dec${ch}sion: valid long decision line`)) labelDecisionI.push(cp);
      if (lAlternative.test(`- Alternat${ch}ve: valid long alternative line`)) {
        labelAlternativeI.push(cp);
      }
      if (lWhy.test(`- Why stay/p${ch}vot: valid long pivot line`)) labelWhyStayPivotI.push(cp);
      if (lChanges.test(`- Change${ch}: valid long changes line`)) labelChangesS.push(cp);
      if (lAssumed.test(`- A${ch}sumed: valid long assumed line`)) labelAssumedS.push(cp);
      if (lYouWant.test(`- You w${ch}nt: valid long goal line`)) labelYouWantA.push(cp);
    }

    assert.strictEqual(scanned, 1_112_064);
    // Spot-check critical boundary code points before exhaustive array comparisons.
    assert.include(sha64Prefix, 0x0345, "U+0345 before hash must match SHA64_RE");
    assert.include(sha64Suffix, 0x0345, "U+0345 after hash must match SHA64_RE");
    assert.include(priorShaI, 0x0130, "Turkish İ must match PRIOR_PROPOSAL_SHA_LINE_RE");
    assert.include(priorShaI, 0x0131, "Turkish ı must match PRIOR_PROPOSAL_SHA_LINE_RE");
    assert.include(headingSummaryS, 0x017f, "Long s (ſ) must match Summary heading");
    assert.include(headingPremiseK, 0x212a, "Kelvin sign (K) must match Premise check heading");
    assert.include(pathDot, 0x2028, "U+2028 must match PROPOSAL_PATH_LINE_RE");
    assert.include(pathDot, 0x2029, "U+2029 must match PROPOSAL_PATH_LINE_RE");

    assert.deepStrictEqual(rleRanges(sha64Prefix), py.sha64Prefix, "SHA64_RE prefix 1.11M");
    assert.deepStrictEqual(rleRanges(sha64Suffix), py.sha64Suffix, "SHA64_RE suffix 1.11M");
    assert.deepStrictEqual(rleRanges(pathDot), py.pathDot, "PROPOSAL_PATH_LINE_RE dot 1.11M");
    assert.deepStrictEqual(rleRanges(labelDot), py.labelDot, "LABEL_LINES dot 1.11M");
    assert.deepStrictEqual(priorShaI, py.priorShaI, "PRIOR_PROPOSAL_SHA_LINE_RE I");
    assert.deepStrictEqual(proposalShaS, py.proposalShaS, "PROPOSAL_SHA_LINE_RE S");
    assert.deepStrictEqual(proposalPathS, py.proposalPathS, "PROPOSAL_PATH_LINE_RE S");
    assert.deepStrictEqual(proposalShaHex, py.proposalShaHex, "PROPOSAL_SHA_LINE_RE hex");
    assert.deepStrictEqual(priorShaHex, py.priorShaHex, "PRIOR_PROPOSAL_SHA_LINE_RE hex");
    assert.deepStrictEqual(headingSummaryS, py.headingSummaryS, "Heading Summary S");
    assert.deepStrictEqual(
      headingInMyOwnWordsI,
      py.headingInMyOwnWordsI,
      "Heading In my own words I",
    );
    assert.deepStrictEqual(headingSplitI, py.headingSplitI, "Heading Split positions I");
    assert.deepStrictEqual(headingPremiseI, py.headingPremiseI, "Heading Premise check I");
    assert.deepStrictEqual(headingPremiseK, py.headingPremiseK, "Heading Premise check K");
    assert.deepStrictEqual(labelDecisionI, py.labelDecisionI, "Label Decision I");
    assert.deepStrictEqual(labelAlternativeI, py.labelAlternativeI, "Label Alternative I");
    assert.deepStrictEqual(labelWhyStayPivotI, py.labelWhyStayPivotI, "Label Why stay/pivot I");
    assert.deepStrictEqual(labelChangesS, py.labelChangesS, "Label Changes S");
    assert.deepStrictEqual(labelAssumedS, py.labelAssumedS, "Label Assumed S");
    assert.deepStrictEqual(labelYouWantA, py.labelYouWantA, "Label You want A");
  });

  it("matches CPython 3.15 canonicalPathKey across 90 Windows paths (incl. C:, ///a/b/c/, and extended UNC)", () => {
    assert.isAtLeast(WINDOWS_NORM_CASES.length, 70);
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-canon-90-"));
    const py = runPython({ db: null, canonPaths: WINDOWS_NORM_CASES }, work);
    WINDOWS_NORM_CASES.forEach((raw, idx) => {
      assert.strictEqual(
        ProposalGate.canonicalPathKey(raw),
        py.canonPaths[idx],
        `canonicalPathKey[${idx}] ${JSON.stringify(raw)}`,
      );
    });
  });

  it("matches CPython 3.15 ntpath.normpath and ntpath.splitroot across 90 Windows paths", () => {
    assert.isAtLeast(WINDOWS_NORM_CASES.length, 70);
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-ntpath-"));
    const py = runPython(
      {
        db: null,
        ntNormpaths: WINDOWS_NORM_CASES,
        ntSplitroots: WINDOWS_NORM_CASES,
      },
      work,
    );

    WINDOWS_NORM_CASES.forEach((raw, idx) => {
      assert.deepStrictEqual(
        ProposalGate.pyNtSplitroot(raw),
        py.ntSplitroots[idx],
        `pyNtSplitroot[${idx}] ${JSON.stringify(raw)}`,
      );
      assert.strictEqual(
        ProposalGate.pyNtNormpath(raw),
        py.ntNormpaths[idx],
        `pyNtNormpath[${idx}] ${JSON.stringify(raw)}`,
      );
    });
  });

  it.effect(
    "Finding 1: U+2028 and U+2029 in PROPOSAL_PATH connect post-cutoff lineage and enforce TWO_ROUND_CAP_REACHED",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f1-sep-"));
        for (const [tag, sep] of [
          ["ls", "\u2028"],
          ["ps", "\u2029"],
        ] as const) {
          const r1 = draft(`F1 ${tag} R1`);
          const r2 = draft(`F1 ${tag} R2`);
          const r3 = draft(`F1 ${tag} R3`);
          const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1).body);
          const r2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r2).body);
          const r3Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r3).body);
          const propPath = `C:/reports/plan${sep}v1.md`;
          const db = buildMinimalDb([
            {
              id: `f1-${tag}-1`,
              hash: r1Sha,
              proposalPath: propPath,
              model: "gemini-4-neon",
              provider: "antigravity_jk10",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(10),
              completedAt: postAt(11),
            },
            {
              id: `f1-${tag}-2`,
              hash: r2Sha,
              proposalPath: propPath,
              model: "gpt-6.3-astra",
              provider: "codex",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(12),
              completedAt: postAt(13),
            },
            {
              id: `f1-${tag}-3`,
              hash: r3Sha,
              proposalPath: propPath,
              model: "gemini-4-neon",
              provider: "antigravity_jk10",
              status: "completed",
              reply: "VERDICT: ACCEPT",
              created: postAt(14),
              completedAt: postAt(15),
            },
          ]);
          const py = runPython({ db, drafts: { r3: b64(r3) } }, work);
          const ts = yield* withFixtureDb(py.dbPath, (sql) =>
            ProposalGate.checkDraftBytes(
              Buffer.from(r3, "utf8"),
              ProposalGate.sqlReviewLookup(sql),
              { draftPath: py.drafts.r3!.draftPath },
            ),
          );
          assert.strictEqual(ts.code, "TWO_ROUND_CAP_REACHED", tag);
          assert.strictEqual(ts.exitCode, py.drafts.r3!.rc, tag);
          assert.strictEqual(ts.line, py.drafts.r3!.out, tag);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 2: Turkish İ and ı in PRIOR_PROPOSAL_SHA256 link post-cutoff lineage and enforce TWO_ROUND_CAP_REACHED",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f2-prior-"));
        for (const [tag, header] of [
          ["dotted", "PR\u0130OR_PROPOSAL_SHA256"],
          ["dotless", "PR\u0131OR_PROPOSAL_SHA256"],
        ] as const) {
          const r1 = draft(`F2 ${tag} R1`);
          const r2 = draft(`F2 ${tag} R2`);
          const r3 = draft(`F2 ${tag} R3`);
          const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1).body);
          const r2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r2).body);
          const r3Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r3).body);
          const db = buildMinimalDb([
            {
              id: `f2-${tag}-1`,
              hash: r1Sha,
              model: "gemini-4-neon",
              provider: "antigravity_jk10",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(10),
              completedAt: postAt(11),
            },
            {
              id: `f2-${tag}-2`,
              hash: r2Sha,
              priorHash: r1Sha,
              priorHeaderLabel: header,
              model: "gpt-6.3-astra",
              provider: "codex",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(12),
              completedAt: postAt(13),
            },
            {
              id: `f2-${tag}-3`,
              hash: r3Sha,
              priorHash: r2Sha,
              priorHeaderLabel: header,
              model: "gemini-4-neon",
              provider: "antigravity_jk10",
              status: "completed",
              reply: "VERDICT: ACCEPT",
              created: postAt(14),
              completedAt: postAt(15),
            },
          ]);
          const py = runPython({ db, drafts: { r3: b64(r3) } }, work);
          const ts = yield* withFixtureDb(py.dbPath, (sql) =>
            ProposalGate.checkDraftBytes(
              Buffer.from(r3, "utf8"),
              ProposalGate.sqlReviewLookup(sql),
              { draftPath: py.drafts.r3!.draftPath },
            ),
          );
          assert.strictEqual(ts.code, "TWO_ROUND_CAP_REACHED", tag);
          assert.strictEqual(ts.exitCode, py.drafts.r3!.rc, tag);
          assert.strictEqual(ts.line, py.drafts.r3!.out, tag);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 3: duplicate Turkish Split positions heading + Turkish In my own words & Premise check headings match Python",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f3-headings-"));
        const r1 = draft("F3 dup split R1");
        const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1).body);
        const dupSplitR2 = draft(
          "F3 dup split R2",
          "\n## SPL\u0130T POS\u0130T\u0130ONS\nNo prior hash cited here at all.\n\n" +
            `## Split positions\nRound 1 (${r1Sha}) was rejected; round 2 disagrees.\n`,
        );
        const dupSplitR2Sha = ProposalGate.canonicalSha256(
          ProposalGate.splitHashedBody(dupSplitR2).body,
        );
        const oldFormTurkish = "# P\n\n## \u0130n my own words\nGoal: keep long threads going.\n";
        const preR1 = draft("F3 prem R1");
        const preR2 = draft("F3 prem R2");
        const preR3 = draft(
          "F3 prem R3",
          "\n## Prem\u0131se check\n" +
            "- **Assumed:** Retry loop could be patched in place without state changes.\n" +
            "- **Alternative:** Replace flag with an explicit state transition table.\n" +
            "- **Why stay/pivot:** Pivot so duplicate transitions are unrepresentable.\n",
        );
        const preR1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(preR1).body);
        const preR2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(preR2).body);
        const preR3Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(preR3).body);
        const db = buildMinimalDb([
          {
            id: "f3-sp-1",
            hash: r1Sha,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(10),
            completedAt: postAt(11),
          },
          {
            id: "f3-sp-2",
            hash: dupSplitR2Sha,
            priorHash: r1Sha,
            model: "gpt-6.3-astra",
            provider: "codex",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(14),
            completedAt: postAt(15),
          },
          {
            id: "f3-pre-1",
            hash: preR1Sha,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: at(10),
            completedAt: at(11),
          },
          {
            id: "f3-pre-2",
            hash: preR2Sha,
            priorHash: preR1Sha,
            model: "gpt-6.3-astra",
            provider: "codex",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: at(12),
            completedAt: at(13),
          },
          {
            id: "f3-pre-3",
            hash: preR3Sha,
            priorHash: preR2Sha,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
            created: at(14),
            completedAt: at(15),
          },
        ]);
        const drafts = {
          dupSplitR2: b64(dupSplitR2),
          oldFormTurkish: b64(oldFormTurkish),
          preR3: b64(preR3),
        };
        const py = runPython({ db, drafts }, work);
        const results = yield* withFixtureDb(py.dbPath, (sql) =>
          Effect.forEach(
            [
              ["dupSplitR2", dupSplitR2, "TWO_ROUND_CAP_REACHED"],
              ["oldFormTurkish", oldFormTurkish, "MISSING_SUMMARY"],
              ["preR3", preR3, "READY"],
            ] as const,
            ([name, text, expectedCode]) =>
              ProposalGate.checkDraftBytes(
                Buffer.from(text, "utf8"),
                ProposalGate.sqlReviewLookup(sql),
                { draftPath: py.drafts[name]!.draftPath },
              ).pipe(Effect.map((ts) => [name, expectedCode, ts] as const)),
          ),
        );
        for (const [name, expectedCode, ts] of results) {
          assert.strictEqual(ts.code, expectedCode, name);
          assert.strictEqual(ts.summaryMessage, py.drafts[name]!.summaryMessage, name);
          assert.strictEqual(ts.exitCode, py.drafts[name]!.rc, name);
          assert.strictEqual(ts.line, py.drafts[name]!.out, name);
        }
        assert.include(py.drafts.oldFormTurkish!.summaryMessage!, "old form");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 4: Turkish İ and ı in DECİSİON, Decısıon, Alternatıve, and Why stay/pıvot match Python",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f4-labels-"));
        const decUpper =
          "# Proposal: F4 upper\n\n## Summary\n" +
          "- **You want:** Long threads to keep going on their own.\n" +
          "- **Changes:** Updates context_reminder.py to re-remind after compaction.\n" +
          "- **DEC\u0130S\u0130ON:** Reply approve to install the updated script.\n";
        const decDotless =
          "# Proposal: F4 dotless\n\n## Summary\n" +
          "- **You want:** Long threads to keep going on their own.\n" +
          "- **Changes:** Updates context_reminder.py to re-remind after compaction.\n" +
          "- **Dec\u0131s\u0131on:** Reply approve to install the updated script.\n";
        const premR1 = draft("F4 prem R1");
        const premR2 = draft("F4 prem R2");
        const premLabels = draft(
          "F4 prem labels",
          "\n## Premise check\n" +
            "- **Assumed:** Retry loop could be patched in place without state changes.\n" +
            "- **Alternat\u0131ve:** Replace flag with an explicit state transition table.\n" +
            "- **Why stay/p\u0131vot:** Pivot so duplicate transitions are unrepresentable.\n",
        );
        const shaOfLocal = (t: string) =>
          ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(t).body);
        const db = buildMinimalDb([
          {
            id: "f4-du",
            hash: shaOfLocal(decUpper),
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
          },
          {
            id: "f4-dd",
            hash: shaOfLocal(decDotless),
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
          },
          {
            id: "f4-p1",
            hash: shaOfLocal(premR1),
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: at(10),
            completedAt: at(11),
          },
          {
            id: "f4-p2",
            hash: shaOfLocal(premR2),
            priorHash: shaOfLocal(premR1),
            model: "gpt-6.3-astra",
            provider: "codex",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: at(12),
            completedAt: at(13),
          },
          {
            id: "f4-p3",
            hash: shaOfLocal(premLabels),
            priorHash: shaOfLocal(premR2),
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
            created: at(14),
            completedAt: at(15),
          },
        ]);
        const py = runPython(
          {
            db,
            drafts: {
              decUpper: b64(decUpper),
              decDotless: b64(decDotless),
              premLabels: b64(premLabels),
            },
          },
          work,
        );
        const results = yield* withFixtureDb(py.dbPath, (sql) =>
          Effect.forEach(
            [
              ["decUpper", decUpper],
              ["decDotless", decDotless],
              ["premLabels", premLabels],
            ] as const,
            ([name, text]) =>
              ProposalGate.checkDraftBytes(
                Buffer.from(text, "utf8"),
                ProposalGate.sqlReviewLookup(sql),
                { draftPath: py.drafts[name]!.draftPath },
              ).pipe(Effect.map((ts) => [name, ts] as const)),
          ),
        );
        for (const [name, ts] of results) {
          assert.strictEqual(ts.code, "READY", name);
          assert.strictEqual(ts.summaryOk, py.drafts[name]!.summaryOk, name);
          assert.strictEqual(ts.exitCode, py.drafts[name]!.rc, name);
          assert.strictEqual(ts.line, py.drafts[name]!.out, name);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 5: combining mark U+0345 immediately before and after cited prior hash matches Python SPLIT",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f5-u0345-"));
        for (const [tag, wrap] of [
          ["before", (h: string) => `\u0345${h}`],
          ["after", (h: string) => `${h}\u0345`],
          ["both", (h: string) => `\u0345${h}\u0345`],
        ] as const) {
          const r1 = draft(`F5 ${tag} R1`);
          const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1).body);
          const r2 = draft(
            `F5 ${tag} R2`,
            `\n## Split positions\nRound 1 (${wrap(r1Sha)}) rejected; round 2 disagrees.\n`,
          );
          const r2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r2).body);
          const db = buildMinimalDb([
            {
              id: `f5-${tag}-1`,
              hash: r1Sha,
              model: "gemini-4-neon",
              provider: "antigravity_jk10",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(10),
              completedAt: postAt(11),
            },
            {
              id: `f5-${tag}-2`,
              hash: r2Sha,
              priorHash: r1Sha,
              model: "gpt-6.3-astra",
              provider: "codex",
              status: "completed",
              reply: "VERDICT: REJECT",
              created: postAt(14),
              completedAt: postAt(15),
            },
          ]);
          const py = runPython({ db, drafts: { r2: b64(r2) } }, work);
          const ts = yield* withFixtureDb(py.dbPath, (sql) =>
            ProposalGate.checkDraftBytes(
              Buffer.from(r2, "utf8"),
              ProposalGate.sqlReviewLookup(sql),
              { draftPath: py.drafts.r2!.draftPath },
            ),
          );
          assert.strictEqual(ts.code, "SPLIT", tag);
          assert.strictEqual(ts.exitCode, py.drafts.r2!.rc, tag);
          assert.strictEqual(ts.line, py.drafts.r2!.out, tag);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["single-dotdot (share\\..\\b)", "\\\\?\\UNC\\server\\share\\..\\b"],
    ["double-dotdot (share\\..\\..\\b)", "\\\\?\\UNC\\server\\share\\..\\..\\b"],
    ["nested passing control (share\\a\\..\\b)", "\\\\?\\UNC\\server\\share\\a\\..\\b"],
  ] as const)(
    "Finding 6: extended UNC parent traversal %s connects post-cutoff lineage and enforces TWO_ROUND_CAP_REACHED",
    ([label, r3UncPath]) =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-f6-unc-"));
        const baseUncPath = "\\\\?\\UNC\\server\\share\\b";
        const r1 = draft(`F6 ${label} R1`);
        const r2 = draft(`F6 ${label} R2`);
        const r3 = draft(`F6 ${label} R3`);
        const r1Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r1).body);
        const r2Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r2).body);
        const r3Sha = ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(r3).body);
        const db = buildMinimalDb([
          {
            id: "f6-1",
            hash: r1Sha,
            proposalPath: baseUncPath,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(10),
            completedAt: postAt(11),
          },
          {
            id: "f6-2",
            hash: r2Sha,
            proposalPath: baseUncPath,
            model: "gpt-6.3-astra",
            provider: "codex",
            status: "completed",
            reply: "VERDICT: REJECT",
            created: postAt(12),
            completedAt: postAt(13),
          },
          {
            id: "f6-3",
            hash: r3Sha,
            proposalPath: r3UncPath,
            model: "gemini-4-neon",
            provider: "antigravity_jk10",
            status: "completed",
            reply: "VERDICT: ACCEPT",
            created: postAt(14),
            completedAt: postAt(15),
          },
        ]);
        const py = runPython({ db, drafts: { r3: b64(r3) } }, work);
        const ts = yield* withFixtureDb(py.dbPath, (sql) =>
          ProposalGate.checkDraftBytes(Buffer.from(r3, "utf8"), ProposalGate.sqlReviewLookup(sql), {
            draftPath: py.drafts.r3!.draftPath,
          }),
        );
        assert.strictEqual(ts.code, "TWO_ROUND_CAP_REACHED", label);
        assert.strictEqual(ts.exitCode, py.drafts.r3!.rc, label);
        assert.strictEqual(ts.line, py.drafts.r3!.out, label);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches proposal_gate.py on factual schema validation, SCHEMA_CUTOFF_UTC and pre-cutoff exemptions, without its retired path pins",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(ProposalGate.SCHEMA_CUTOFF_UTC, "2026-12-17T21:49:45Z");
        assert.strictEqual(ProposalGate.FACTUAL_SCHEMA_SECTIONS.length, 5);

        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pgate-factual-"));
        const summaryOnly = `# Proposal: Summary Only\n\n${summary()}`;
        const fullFive = draft("Full Five");
        const missingOne = fullFive.replace(
          "## Not covered\nUnrelated historical proposals and legacy pinned records.\n",
          "",
        );
        const punctOnly = fullFive.replace(
          "Revert the branch commit; zero paid APIs or external spend.",
          "- **`>` | --- ### ok",
        );
        const astralShort = fullFive.replace(
          "Revert the branch commit; zero paid APIs or external spend.",
          "😀😀😀😀😀😀😀😀😀",
        );
        const turkishHeadings = fullFive
          .replace("## Observed facts & file paths", "## Observed facts & f\u0130le paths")
          .replace("## Rejected alternatives", "## Rejected alternat\u0131ves");

        const postReviewedOnly = `${summaryOnly}\nPost-cutoff reviewed.\n`;
        const postSplitR1 = `${summaryOnly}\nPost-cutoff split R1.\n`;
        const preReviewedOnly = `${summaryOnly}\nPre-cutoff reviewed.\n`;
        const postPinOnly = `${summaryOnly}\nLegacy pinned post-cutoff.\n`;
        const shaOf = (text: string) =>
          ProposalGate.canonicalSha256(ProposalGate.splitHashedBody(text).body);
        const postSplitR2 = `${summaryOnly}\n## Split positions\nRound 1 (${shaOf(postSplitR1)}) rejected; round 2 disagrees.\n`;

        const rev = (
          id: string,
          text: string,
          reply: string,
          day: number,
          min: number,
          priorText?: string,
        ) => ({
          id,
          hash: shaOf(text),
          ...(priorText === undefined ? {} : { priorHash: shaOf(priorText) }),
          model: "gemini-4-neon",
          provider: "antigravity_jk10",
          status: "completed",
          reply,
          created: `2026-12-${day}T10:0${min}:00Z`,
          completedAt: `2026-12-${day}T10:0${min + 1}:00Z`,
        });
        const db = buildMinimalDb([
          rev("fs-post", postReviewedOnly, "VERDICT: ACCEPT", 18, 0),
          rev("fs-s1", postSplitR1, "VERDICT: REJECT", 18, 2),
          rev("fs-s2", postSplitR2, "VERDICT: REJECT", 18, 4, postSplitR1),
          rev("fs-pre", preReviewedOnly, "VERDICT: ACCEPT", 16, 0),
          rev("fs-pin", postPinOnly, "VERDICT: ACCEPT", 18, 6),
        ]);

        const cases: Record<
          string,
          {
            readonly spec: DraftSpec;
            readonly expected: ProposalGate.GateCode;
            readonly retiredPin?: true;
          }
        > = {
          emptySummaryOnly: { spec: b64(summaryOnly), expected: "MISSING_FACTUAL_SCHEMA" },
          missingOne: { spec: b64(missingOne), expected: "MISSING_FACTUAL_SCHEMA" },
          punctOnly: { spec: b64(punctOnly), expected: "MISSING_FACTUAL_SCHEMA" },
          astralShort: { spec: b64(astralShort), expected: "MISSING_FACTUAL_SCHEMA" },
          turkishHeadings: { spec: b64(turkishHeadings), expected: "NO_REVIEW" },
          postReviewedOnly: { spec: b64(postReviewedOnly), expected: "MISSING_FACTUAL_SCHEMA" },
          postSplitR2: { spec: b64(postSplitR2), expected: "MISSING_FACTUAL_SCHEMA" },
          preReviewedOnly: { spec: b64(preReviewedOnly), expected: "READY" },
          preForcedPostCutoff: {
            spec: { b64: b64(preReviewedOnly), schemaCutoff: "2026-12-16T09:00:00Z" },
            expected: "MISSING_FACTUAL_SCHEMA",
          },
          invalidSchemaCutoff: {
            spec: { b64: b64(fullFive), schemaCutoff: "not-a-timestamp" },
            expected: "INVALID_SCHEMA_CUTOFF",
          },
          invalidSchemaCutoffQuote: {
            spec: { b64: b64(fullFive), schemaCutoff: "it's-bad" },
            expected: "INVALID_SCHEMA_CUTOFF",
          },
        };
        RETIRED_PINNED_PATHS.forEach((relPin, idx) => {
          cases[`retiredPin_${idx}`] = {
            spec: { b64: b64(postPinOnly), pathName: `legacy-root/${relPin}` },
            expected: "MISSING_FACTUAL_SCHEMA",
            retiredPin: true,
          };
        });

        const draftSpecs = Object.fromEntries(
          Object.entries(cases).map(([name, entry]) => [name, entry.spec]),
        );
        const py = runPython({ db, drafts: draftSpecs }, work);

        yield* withFixtureDb(py.dbPath, (sql) =>
          Effect.gen(function* () {
            const lookup = ProposalGate.sqlReviewLookup(sql);
            for (const [name, entry] of Object.entries(cases)) {
              const encoded = typeof entry.spec === "string" ? entry.spec : entry.spec.b64;
              const schemaCutoff =
                typeof entry.spec === "string" ? undefined : entry.spec.schemaCutoff;
              const pyDraft = py.drafts[name]!;
              const rawBytes = Buffer.from(encoded, "base64");
              const body = ProposalGate.splitHashedBody(
                ProposalGate.decodeDraftBytes(rawBytes)!,
              ).body;
              const tsSchema = ProposalGate.validateFactualSchema(body);
              assert.strictEqual(tsSchema.ok, pyDraft.factualSchemaOk, `${name}: factualSchemaOk`);
              assert.strictEqual(
                tsSchema.message,
                pyDraft.factualSchemaMessage,
                `${name}: factualSchemaMessage`,
              );
              const ts = yield* ProposalGate.checkDraftBytes(rawBytes, lookup, {
                ...(pyDraft.draftPath === undefined ? {} : { draftPath: pyDraft.draftPath }),
                ...(schemaCutoff === undefined ? {} : { schemaCutoff }),
              });
              assert.strictEqual(ts.code, entry.expected, `${name}: code`);
              if (entry.retiredPin) {
                assert.isTrue(pyDraft.out?.startsWith("GATE_STAMP: READY"), name);
                continue;
              }
              assert.strictEqual(ts.exitCode, pyDraft.rc, `${name}: exitCode`);
              assert.strictEqual(ts.line, pyDraft.out, `${name}: gate line`);
            }
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
