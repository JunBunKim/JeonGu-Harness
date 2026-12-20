import { describe, expect, it } from "vite-plus/test";
import { formatReviewMarkLocation, parseReviewMarkSeconds } from "./reviewItemPreview.logic";

describe("reviewItemPreview.logic", () => {
  it("parses review mark timestamps and frames into seconds", () => {
    expect(parseReviewMarkSeconds({ at: "0:04" })).toBe(4);
    expect(parseReviewMarkSeconds({ at: "1:02:03.5" })).toBe(3723.5);
    expect(parseReviewMarkSeconds({ at: "12.5s" })).toBe(12.5);
    expect(parseReviewMarkSeconds({ frame: 45 }, 30)).toBe(1.5);
    expect(parseReviewMarkSeconds({ frame: 45 })).toBeNull();
    expect(parseReviewMarkSeconds({ at: "bad" })).toBeNull();
    expect(formatReviewMarkLocation({ frame: 12 })).toBe("f12");
    expect(formatReviewMarkLocation({ at: "0:04", frame: 12 })).toBe("0:04");
  });
});
