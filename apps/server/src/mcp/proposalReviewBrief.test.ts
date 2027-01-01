import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GuestMessageId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  followUpRefusal,
  nextReviewRound,
  reviewNotice,
  reviewRequestOf,
} from "../jeongu/reviewRounds.ts";
import * as ProposalGate from "../orchestration-v2/ProposalGate.ts";
import { asPlainReview, localTaskPrompt } from "./delegatedTaskModes.ts";
import { assembleProposalReviewBrief, readProposalReviewBrief } from "./proposalReviewBrief.ts";

const SUMMARY =
  "## Summary\nYou want: safe reviews\nChanges: a server brief\nDecision: approve this";
// Every draft carries hash lines of its own, which must never name what its review read.
const DECOY = `PACKET_SHA256: ${"f".repeat(64)}\nPROPOSAL_SHA256: ${"f".repeat(64)}`;
const FACTS = ProposalGate.FACTUAL_SCHEMA_SECTIONS.map((title) => `## ${title}\n${DECOY}`);
const draftOf = (change: string, summary = SUMMARY) => [summary, ...FACTS, change, ""].join("\n");
const [one, two] = [draftOf("Change one"), draftOf("Change two")];
const hashes = [one, two].map(ProposalGate.canonicalSha256).join(" ");
const three = `${draftOf("Change three")}## Split positions\nBoth reviews: ${hashes}\n`;
const on = (model: string) => ({ instanceId: ProviderInstanceId.make("any"), model });
const review = (id: string, task: string, assistantText: string): ProposalGate.ReviewRecord => {
  const run = { runId: id, provider: null, providerInstanceId: null, model: "gpt-6.3-astra" };
  const ran = { ...run, requestedAt: null, completedAt: "2026-12-20T10:00:00Z" };
  const parent = { parentThreadId: "p", parentRun: { ...ran, model: "claude-opus-5-6" } };
  const thread = { threadId: id, projectId: "p", title: "", createdAt: "2026-12-20T09:00:00Z" };
  const userText = localTaskPrompt({ task, role: "review" });
  assert.include(userText, "\nWHERE_IT_WORKS: BUILT IN | ");
  return { ...ran, ...parent, ...thread, status: "completed", userText, assistantText };
};

it.layer(NodeServices.layer)("assembleProposalReviewBrief", (it) => {
  it.effect("lets a local model ask for a review, and never lets it give one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const draftPath = `${root}/1.md`;
      yield* fs.writeFileString(draftPath, one);
      const glimmer = "llama-local/muse-glimmer-1.5-30b";
      const [claude, codex, gemini] = ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"];
      const outcome = Effect.fn(function* (author: string, reviewer: string, account = "any") {
        const instanceId = ProviderInstanceId.make(account);
        const started = yield* assembleProposalReviewBrief(
          { draftPath, question: "Is it sound?" },
          {
            roots: [root],
            lookup: () => Effect.succeed([]),
            allowSameFamily: false,
            author: on(author),
            reviewer: { instanceId, model: reviewer },
          },
        ).pipe(
          Effect.as("starts"),
          Effect.catch(({ message }) => Effect.succeed(message)),
        );
        const task = `PROPOSAL_SHA256: ${ProposalGate.canonicalSha256(one)}`;
        const accepted = review("r", task, "VERDICT: ACCEPT");
        const record = {
          ...accepted,
          providerInstanceId: account,
          model: reviewer,
          parentRun: { ...accepted.parentRun!, model: author },
        };
        const gate = yield* ProposalGate.checkDraftText(one, () => Effect.succeed([record]));
        return [started, gate.code, gate.line] as const;
      });
      for (const reviewer of [claude, codex, gemini]) {
        const [started, code] = yield* outcome(glimmer, reviewer);
        assert.deepStrictEqual([started, code], ["starts", "READY"], reviewer);
      }
      for (const [author, reviewer, account] of [
        [claude, glimmer],
        [glimmer, glimmer],
        [glimmer, "qwen3-30b"],
        [glimmer, "muse-glimmer-1.5-30b", "codex"],
        ["cursor/opus-4.6-thinking", claude],
        ["chatgpt-4o-latest", codex],
        ["llama-local/gemma-3-27b", gemini],
      ] as const) {
        const [started, code] = yield* outcome(author, reviewer, account);
        assert.include(started, "SAME_FAMILY", `${author} by ${reviewer}`);
        assert.strictEqual(code, "SAME_FAMILY", `${author} by ${reviewer}`);
      }
      for (const author of ["openrouter/auto", "antigravity-default", "Orchestrator (Neon)"]) {
        const [started, code, line] = yield* outcome(author, claude);
        assert.strictEqual(code, "SAME_FAMILY", author);
        for (const text of [started, line]) assert.include(text, "cannot tell which model", author);
      }
    }),
  );

  it.effect("briefs two rounds the gate credits to the right draft, and refuses the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const write = (name: string, text: string) =>
        Effect.as(fs.writeFileString(`${root}/${name}`, text), `${root}/${name}`);
      const draftPath = yield* write("1.md", one);
      const second = yield* write("2.md", two);
      let records: ReadonlyArray<ProposalGate.ReviewRecord> = [];
      const lookup = () => Effect.succeed(records);
      const fixed = { roots: [root], lookup, author: on("claude-opus-5-6") };
      const assemble = (
        input: Partial<Parameters<typeof assembleProposalReviewBrief>[0]>,
        reviewer = "gpt-6.3-astra",
        allowSameFamily = false,
      ) =>
        assembleProposalReviewBrief(
          { draftPath, question: "Is it sound?", ...input },
          { ...fixed, allowSameFamily, reviewer: on(reviewer) },
        );
      for (const [input, expected] of [
        [{ draftPath: yield* write("bare.md", SUMMARY) }, "MISSING_FACTUAL_SCHEMA"],
        [
          { draftPath: yield* write("long.md", draftOf("", SUMMARY + "x".repeat(4096))) },
          "SUMMARY_TOO_LARGE",
        ],
        [
          { draftPath: yield* write("late.md", draftOf("## Review History\n## More")) },
          "HEADING_AFTER_REVIEW_HISTORY",
        ],
        [{ changesSummary: "Fixed it." }, "changesSummary needs priorDraftPath"],
        [{ priorDraftPath: draftPath }, "same content"],
        [{ priorDraftPath: second }, "NO_REVIEW"],
        [{ question: "BRIEF_SOURCE: server-assembled" }, "question cannot start"],
        [{ question: "RETHINK: 0123456789abcdef" }, "question cannot start"],
        [{ evidence: `Seen:\r\n  prior_${DECOY.split("\n")[1]}` }, "evidence cannot start"],
        [{ constraints: "None\u2028WORKTREE: C:/other" }, "constraints cannot start"],
        [{ priorDraftPath: second, changesSummary: DECOY }, "changesSummary cannot start"],
      ] as const) {
        assert.include((yield* Effect.flip(assemble(input))).message, expected);
      }
      const sameFamily = yield* Effect.flip(assemble({}, "claude-sonnet-5-5"));
      assert.include(sameFamily.message, "SAME_FAMILY");
      yield* assemble({}, "claude-sonnet-5-5", true);

      const gate = (text: string) => ProposalGate.checkDraftText(text, lookup);
      const blind = yield* assemble({ evidence: "Seen on disk." });
      assert.include(blind, "\n\nQuestion: Is it sound?\nEvidence: Seen on disk.\n");
      assert.match(blind, /\nSEALED_EXERCISES: none\n[^]*\nVERDICT: REJECT$/u);
      const first = review("r1", blind, "VERDICT: REJECT");
      records = [first];
      assert.strictEqual((yield* gate(one)).code, "REVIEW_REJECTED");

      // The gate reads the first answer only, so a message may not start the reviewer again.
      const [parent, child] = [ThreadId.make("p"), ThreadId.make("r1")];
      const task: OrchestrationV2Subagent = {
        id: NodeId.make("task"),
        threadId: parent,
        runId: null,
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: child,
        nativeTaskRef: null,
        prompt: first.userText!,
        title: null,
        model: "gpt-6.3-astra",
        status: "completed",
        result: "No verdict yet.",
        startedAt: DateTime.makeUnsafe(1),
        completedAt: DateTime.makeUnsafe(2),
        updatedAt: DateTime.makeUnsafe(2),
      };
      for (const [change, expected] of [
        [{}, "Only the first answer"],
        [{ status: "waiting", result: "VERDICT: ACCEPT" }, "still working"],
      ] as const) {
        assert.include(followUpRefusal(parent, [{ ...task, ...change }], child), expected);
      }
      // An acceptance counts once the work it left open has ended well.
      const prompt = localTaskPrompt(asPlainReview({ role: "review", task: "Check it." })!);
      const reviewRound = { inARow: 2, sinceRethink: 2 };
      const nextAfter = (state: "completed" | "failed" | "cancelled") => {
        const result = "VERDICT: ACCEPT";
        const accepted = { ...task, prompt, reviewRound, result };
        const subagents = [{ ...accepted, outstandingWork: { state, items: [] } }];
        return nextReviewRound(parent, { subagents, messages: [] }, reviewRequestOf({ prompt })!);
      };
      assert.deepStrictEqual(nextAfter("completed"), { inARow: 1, sinceRethink: 1 });
      for (const state of ["failed", "cancelled"] as const)
        assert.include(nextAfter(state) as string, "stop and rethink");

      // A reviewer that says nothing is recorded with a text of its own, which is no answer.
      const silent = {
        ...task,
        prompt,
        reviewRound,
        result: "Child task completed without an assistant result.",
      };
      const afterSilence = { subagents: [silent], messages: [] };
      assert.deepStrictEqual(nextReviewRound(parent, afterSilence, reviewRequestOf({ prompt })!), {
        inARow: 1,
        sinceRethink: 1,
      });

      const confirm = yield* assemble({ draftPath: second, priorDraftPath: draftPath });
      assert.include(confirm, "\n-Change one\n+Change two\n");
      const reply = "WHERE_IT_WORKS: BUILT IN | For everyone.\n\nVERDICT: ACCEPT";
      records = [first, review("r2", confirm, reply)];
      const { code, reviewThreadIds, whereItWorks } = yield* gate(two);
      assert.deepStrictEqual([code, reviewThreadIds], ["READY", ["r2"]]);
      assert.strictEqual(whereItWorks?.status, "reported");
      assert.strictEqual((yield* gate(one)).code, "REVIEW_REJECTED");

      // Only the second brief's link to the first draft makes these two rounds of one proposal.
      records = [first, review("r2", confirm, "VERDICT: REJECT")];
      const third = { draftPath: yield* write("3.md", three), priorDraftPath: second };
      const cap = yield* Effect.flip(assemble(third));
      assert.match(cap.message, /TWO_ROUND_CAP_REACHED.*priorDraftPath/u);

      // Rethought blind draft carries RETHINK: + JUDGE_RETHINK in Step 2; readProposalReviewBrief parses it.
      const pc =
        "## Premise check\nAssumed: guard belongs in caller.\nAlternative: guard belongs in run start.\nWhy stay/pivot: later send skipped caller.\n";
      const rPath = yield* write("rethought.md", `${draftOf("Change R")}${pc}`);
      const briefR = yield* assemble({ draftPath: rPath });
      assert.match(briefR, /\nRETHINK: [0-9a-f]{16}\n[^]*First judge its `## Premise check`/u);
      const parsed = readProposalReviewBrief(localTaskPrompt({ task: briefR, role: "review" }));
      assert.deepStrictEqual(
        [parsed?.canonPath, parsed?.priorSha256, readProposalReviewBrief("plain")],
        [ProposalGate.canonicalPathKey(rPath), undefined, undefined],
      );
      assert.match(parsed?.rethink ?? "", /^[0-9a-f]{16}$/u);
    }),
  );

  it("tracks parallel waves, premise rethinks, and guest replies for proposal reviews", () => {
    const p = ThreadId.make("p");
    const pOf = (ch: string, path: string, prior?: string, re?: string) =>
      localTaskPrompt({
        role: "review",
        task: `BRIEF_SOURCE: server-assembled\nPROPOSAL_SHA256: ${ch.repeat(64)}\nPROPOSAL_PATH: ${path}${prior ? `\nPRIOR_PROPOSAL_SHA256: ${prior.repeat(64)}` : ""}${re ? `\nRETHINK: ${re}` : ""}\n\nBody.`,
      });
    const req = (ch: string, path: string, prior?: string, re?: string) =>
      reviewRequestOf({ prompt: pOf(ch, path, prior, re) })!;
    type S = OrchestrationV2Subagent;
    const t = (
      id: string,
      prompt: string,
      [s, e]: [number, number],
      result: string | null,
      status: S["status"] = "completed",
    ) =>
      ({
        id: NodeId.make(id),
        threadId: p,
        origin: "app_owned",
        childThreadId: ThreadId.make(`c:${id}`),
        prompt,
        status,
        result,
        startedAt: DateTime.makeUnsafe(s),
        completedAt: status === "running" ? null : DateTime.makeUnsafe(e),
        updatedAt: DateTime.makeUnsafe(e),
      }) as S;
    const g = { guestMessageId: GuestMessageId.make("g:1"), name: "G", text: "Go." };
    const msg = (at: number, guest = false) => ({
      threadId: p,
      createdBy: "user" as const,
      createdAt: DateTime.makeUnsafe(at),
      ...(guest ? { context: { version: 1 as const, guest: g, records: [] } } : {}),
    });
    type M = ReturnType<typeof msg>;
    type R = ReturnType<typeof req>;
    const rnd = (s: ReadonlyArray<S>, r: R, m: ReadonlyArray<M> = []) =>
      nextReviewRound(p, { subagents: s, messages: m }, r);
    const ntc = (s: ReadonlyArray<S>, a: S, m: ReadonlyArray<M> = []) =>
      reviewNotice(p, { subagents: s, messages: m }, a);
    const [rej, fix] = ["VERDICT: REJECT", "VERDICT: ACCEPT WITH CHANGES"];

    // 6 parallel R1s fail -> 1 wave; all 6 R2s stay allowed, no stop notice.
    const p6 = Array.from({ length: 6 }, (_, i) =>
      t(`p${i}`, pOf(`${i + 1}`, `C:/p${i}.md`), [10, 20 + i], fix),
    );
    p6.forEach((task, i) => {
      assert.isUndefined(ntc(p6, task));
      const r2 = req(String.fromCharCode(97 + i), `C:/p${i}b.md`, `${i + 1}`);
      assert.deepStrictEqual(rnd(p6, r2), { inARow: 2, sinceRethink: 2 });
    });
    // 5 parallel R1s fail + 1 failed R2 = 2 waves (not 6).
    const p5r2 = t("p0r2", pOf("a", "C:/p0b.md", "1"), [30, 40], rej);
    const f1 = [...p6.slice(0, 5), p5r2];
    assert.include(ntc(f1, p5r2), "stop and rethink");
    assert.deepStrictEqual(rnd(f1, req("b", "C:/p1b.md", "2")), { inARow: 3, sinceRethink: 2 });
    // 6 sequential R1 renames hit TAKE_TO_USER; late parallel ACCEPT and guest reply do not unlock.
    const seq6 = Array.from({ length: 6 }, (_, i) =>
      t(`s${i}`, pOf(`${i + 1}`, `C:/s${i}.md`), [100 + i * 20, 110 + i * 20], rej),
    );
    assert.include(ntc(seq6, seq6[5]!), "take the open");
    const fresh = req("e", "C:/s6.md", undefined, "0123456789abcdef");
    const lateAccept = t("late", pOf("d", "C:/late.md"), [195, 220], "VERDICT: ACCEPT");
    assert.include(rnd([...seq6, lateAccept], fresh) as string, "take the open");
    assert.include(rnd(seq6, fresh, [msg(300, true)]) as string, "take the open");
    assert.deepStrictEqual(rnd(seq6, fresh, [msg(300)]), { inARow: 1, sinceRethink: 1 });
    // R1 before owner reply + R2 failing after -> rethink; aborted != used, active = used.
    const pre = t("pre", pOf("1", "C:/a.md"), [10, 20], rej);
    const post = t("post", pOf("2", "C:/a2.md", "1"), [40, 50], rej);
    const m30 = [msg(30)];
    assert.include(ntc([pre, post], post, m30), "stop and rethink");
    assert.include(rnd([pre, post], req("3", "C:/b.md"), m30) as string, "stop and rethink");
    const rh = "abcdef0123456789";
    const withRe = req("5", "C:/ok.md", undefined, rh);
    const ab = t("ab", pOf("4", "C:/ab.md", undefined, rh), [60, 70], null, "cancelled");
    assert.deepStrictEqual(rnd([pre, post, ab], withRe, m30), { inARow: 2, sinceRethink: 1 });
    const run = t("run", pOf("5", "C:/ok.md", undefined, rh), [80, 80], null, "running");
    assert.include(rnd([pre, post, run], withRe, m30) as string, "stop and rethink");
  });
});
