import { assert, it } from "@effect/vitest";

import * as DispatchQuota from "./DispatchQuota.ts";

const now = Date.parse("2026-06-17T00:00:00Z");
const [soon, later] = ["2026-06-20T00:00:00Z", "2026-06-30T00:00:00Z"];
const session = (usedPercent: number, resetsAt = "2026-06-17T03:00:00Z") => {
  return { id: "primary", kind: "session", usedPercent, resetsAt, windowDurationMins: 300 };
};
const unstated = (id: string, kind: string, usedPercent: number, resetsAt = soon) => {
  return { id, kind, usedPercent, resetsAt };
};
const weekly = { ...unstated("secondary", "weekly", 10), windowDurationMins: 10_080 };

it.each([
  ["a busy session", "codex", [session(97), weekly], ["full", 90, soon]],
  ["a spent session", "codex", [session(100), weekly], ["out", 90, soon]],
  ["an expired session", "codex", [session(5, "2026-06-17"), weekly], ["unknown", 90, soon]],
  ["only a session", "codex", [session(97)], ["full", null, null]],
  ["no weekly duration", "antigravity", [unstated("3p-weekly", "weekly", 85)], ["tight", 15, soon]],
  ["no session duration", "codex", [unstated("primary", "session", 97)], ["full", null, null]],
  ["no monthly duration", "cursor", [unstated("autoPercentUsed", "monthly", 97)], ["low", 3, soon]],
  ["no duration or kind", "grok", [unstated("plan", "other", 97)], ["low", 3, soon]],
  ["two long", "codex", [unstated("m", "monthly", 50, later), weekly], ["full", 50, soon]],
])("quota comes from long windows: %s", (_name, driver, windows, expected) => {
  const provider = { instanceId: "a", driver, auth: {}, usageLimits: { windows } } as never;
  assert.strictEqual(DispatchQuota.classifyProviderQuota(provider, [], now), expected[0]);
  const { state, remainingPercent, resetsAt } = DispatchQuota.summarizeProviderQuota(
    provider,
    [],
    now,
  );
  assert.deepStrictEqual([state, remainingPercent, resetsAt], expected);
});
