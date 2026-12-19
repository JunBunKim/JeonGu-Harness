import { describe, expect, it } from "vite-plus/test";

import { tailLogLines } from "./PullRequestProvider.ts";

describe("tailLogLines", () => {
  it.each([
    ["a\rb\nc\r\nd", "b\nc\nd"],
    ["10%\r50%\r100%\r\n", "100%"],
    ["progress\r", "progress"],
    ["a\r\rb\r", "b"],
    ["\r\r\nnext\r\n", "\nnext"],
  ])(
    "collapses bare CR progress overwrites while preserving CRLF breaks for %j",
    (input, expected) => {
      expect(tailLogLines(input, 10)).toEqual({ log: expected, truncated: false });
    },
  );

  it("tails CRLF lines without losing lines and collapses progress noise before the 32k cap", () => {
    expect(tailLogLines("l1\r\nl2\r\nl3\r\n", 2)).toEqual({ log: "l2\nl3", truncated: true });

    const progress = `${"x".repeat(25_000)}\r${"y".repeat(25_000)}\r\n`;
    expect(tailLogLines(progress, 5)).toEqual({ log: "y".repeat(25_000), truncated: false });
  });

  it("caps collapsed logs at 32k chars without splitting a UTF-16 surrogate pair", () => {
    const emojiLog = `prefix😀${"a".repeat(31_999)}`;
    const result = tailLogLines(emojiLog, 5);
    expect(result.truncated).toBe(true);
    expect(result.log).toBe("a".repeat(31_999));
  });
});
