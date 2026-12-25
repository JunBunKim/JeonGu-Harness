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
  it("parses closed reply phrases, ask-first openers, and quote stripping", () => {
    const chk = (texts: ReadonlyArray<string>, n: number, kind: string, ask = false) => {
      for (const text of texts) {
        expect(readProposalReply(text, n), text).toEqual({ kind });
        expect(shouldConfirmProposalApproval(text, n), text).toBe(ask);
      }
    };
    const single =
      "approve|approved|i approve|approve it|approve this|go ahead|go ahead and run it|go ahead and do it|go ahead and fix it|do it|just do it|run it|just run it|yeah go ahead|Okay, go ahead and do it, then.";
    chk([...single.split("|"), `${q("Proceed?")}\napproved`], 1, "approve");
    chk(["Ultrathink:\napproved"], 1, "approve");
    const chip = "[Earlier note](t3-context://v1/response/r-1) ";
    chk([`${chip}approved`, `Ultrathink:\n${chip}approved`], 1, "none");
    chk(["approved both", "approve both"], 2, "approve");
    chk(["approve all three", "Approved all three!"], 3, "approve");
    chk(["reject", "park it.", "drop it!", "close it"], 1, "close");
    const ask =
      "yeah go ahead and fix it and keep swarming everything you can|approve but wait for codex|approve restart|yeah go ahead and run the diagnostic|do it now|do it and keep going|i approve, go ahead|yes|ok|approved\n> but not the second part|> Should I run this?\napproved!";
    chk(ask.split("|"), 1, "none", true);
    const ignore1 =
      "approve both|approve all three|wait why|sounds good but change X|do i approve this|approved?|no|request changes: use G15?|> approved\n> go ahead|> approve restart|> quoted\napproved?";
    chk(
      [
        ...ignore1.split("|"),
        q("approved"),
        q("approve restart"),
        `${q("approved", "wait why?")}\napproved`,
      ],
      1,
      "none",
    );
    const ignore2 =
      "approved|yeah approve both|ok do 2 but not 1|approve the titles repair and leave the rollover note out|approve all three|request changes: use G15|reject";
    chk(ignore2.split("|"), 2, "none");
    chk(["Sure, approved all three, then!"], 3, "none");
    chk(["approved"], 0, "none");
    for (const [text, note] of [
      ["request changes: use the G15", "use the G15"],
      ["Needs changes - keep port", "keep port"],
    ] as const) {
      expect(readProposalReply(text, 1)).toEqual({ kind: "request_changes", note });
      expect(shouldConfirmProposalApproval(text, 1)).toBe(false);
    }
  });
});
