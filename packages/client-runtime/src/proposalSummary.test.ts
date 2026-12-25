import { expect, it } from "vite-plus/test";

import { splitProposalSummary } from "./proposalSummary.ts";

it.each([
  ["last", "# T\n\n## A\na\n\n", "## Summary\ns\n### Sub\nt", ""],
  ["CRLF, any case", "# T\r\n", "## SUMMARY \r\ns\r\n", "## B\r\nb\r\n"],
  [
    "fenced headings",
    "```md\n## Summary\n```\n",
    "## Summary\n~~~\n## Not a section\n~~~\n",
    "## B\n",
  ],
])(
  "splits out the one Summary and keeps the rest in order: %s",
  (_name, before, summary, after) => {
    expect(splitProposalSummary(before + summary + after)).toEqual({
      summary,
      rest: before + after,
    });
  },
);

it.each(["## A\na", "## Summary\na\n## summary\nb", "````\n```\n## Summary\n````"])(
  "leaves a draft without exactly one Summary alone: %j",
  (body) => expect(splitProposalSummary(body)).toBeNull(),
);
