import { expect, it } from "vite-plus/test";

import { reviewCoverageNote } from "./reviewChecks.logic.ts";

it("leaves a check unmarked only when it is confirmed to cover the version under review", () => {
  const note = (
    coverage?: "current" | "earlier_version" | "unknown",
    checkedRevisionHash?: string,
    revisionHash: string | null = "now",
  ) =>
    reviewCoverageNote(
      {
        provenance: "cli",
        ...(coverage && { coverage }),
        ...(checkedRevisionHash && { checkedRevisionHash }),
      },
      revisionHash,
    );
  expect(note("current", "now")).toBeNull();
  expect(note("earlier_version", "before")).toMatch(/earlier version/);
  for (const unconfirmed of [
    note(),
    note("current"),
    note("unknown", "now"),
    note("current", "before"),
    note("current", "now", null),
  ])
    expect(unconfirmed).toMatch(/Could not confirm/);
});
