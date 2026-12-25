import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { serializeAssistantCitation } from "./assistantCitations.ts";
import { readProposalReply, shouldConfirmProposalApproval } from "./proposalReply.ts";

const q = (text: string, comment?: string) =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("e"),
    threadId: ThreadId.make("t"),
    messageId: MessageId.make("m"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment ? { comment } : {}),
  });

describe("proposalReply", () => {
  it("matches all 19 spec rows, closed lists, and quote stripping", () => {
    const cases: ReadonlyArray<readonly [string, number, string, boolean, string?]> = [
      ["yeah go ahead", 1, "approve", false],
      ["yeah go ahead and fix it and keep swarming everything you can", 1, "none", true],
      ["approved both", 2, "approve", false],
      ["approve both", 2, "approve", false],
      ["approve both", 1, "none", false],
      ["approved", 2, "none", false],
      ["ok do 2 but not 1", 2, "none", false],
      ["approve the titles repair and leave the rollover note out", 2, "none", false],
      ["wait why", 1, "none", false],
      ["sounds good but change X", 1, "none", false],
      ["request changes: use the G15", 1, "request_changes", false, "use the G15"],
      ["approve but wait for codex", 1, "none", true],
      ["do i approve this", 1, "none", false],
      ["approve restart", 1, "none", true],
      ["yeah go ahead and run the diagnostic", 1, "none", true],
      ["yes", 1, "none", true],
      ["ok", 1, "none", true],
      ["approved?", 1, "none", false],
      ["no", 1, "none", false],
      ["Sure, approved all three, then!", 3, "approve", false],
      ["approve all three", 1, "none", false],
      ["approve all three", 2, "none", false],
      ["Okay, go ahead and do it, then.", 1, "approve", false],
      ["Needs changes - keep port", 1, "request_changes", false, "keep port"],
      ["request changes: use G15?", 1, "none", false],
      ["request changes: use G15", 2, "none", false],
      ["approved", 0, "none", false],
      [q("approved"), 1, "none", false],
      [q("approve restart"), 1, "none", false],
      [`${q("Proceed?")}\napproved`, 1, "approve", false],
      [`${q("approved", "wait why?")}\napproved`, 1, "none", false],
      ["> approved\n> go ahead", 1, "none", false],
      ["> approve restart", 1, "none", false],
      ["> Should I run this?\napproved!", 1, "approve", false],
    ];
    for (const [text, count, kind, confirm, note] of cases) {
      const want = note === undefined ? { kind } : { kind, note };
      expect(readProposalReply(text, count), text).toEqual(want);
      expect(shouldConfirmProposalApproval(text, count), text).toBe(confirm);
    }
    const single =
      "approve|approved|i approve|approve it|approve this|go ahead|go ahead and run it|go ahead and do it|go ahead and fix it|do it|just do it|run it|just run it";
    for (const p of single.split("|")) expect(readProposalReply(p, 1)).toEqual({ kind: "approve" });
    for (const p of ["reject", "park it.", "drop it!", "close it"])
      expect(readProposalReply(p, 1)).toEqual({ kind: "close" });
    expect([readProposalReply("reject", 2), readProposalReply("approve all three", 3)]).toEqual([
      { kind: "none" },
      { kind: "approve" },
    ]);
  });
});
