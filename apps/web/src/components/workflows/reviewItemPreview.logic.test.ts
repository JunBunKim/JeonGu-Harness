import { describe, expect, it } from "vite-plus/test";
import { parseReviewMarkSeconds } from "./reviewItemPreview.logic";

describe("reviewItemPreview.logic", () => {
  it("parses review mark timestamps and rejects unknown-timebase frames", () => {
    expect(parseReviewMarkSeconds({ at: "0:04" })).toBe(4);
    expect(parseReviewMarkSeconds({ at: "1:02:03.5" })).toBe(3723.5);
    expect(parseReviewMarkSeconds({ at: "12.5s" })).toBe(12.5);
    expect(parseReviewMarkSeconds({ frame: 45 })).toBeNull();
    expect(parseReviewMarkSeconds({ at: "bad" })).toBeNull();
  });
});
