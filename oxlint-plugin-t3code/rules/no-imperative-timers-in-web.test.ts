import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { LEGACY_WEB_TIMER_ALLOWLIST_CEILING } from "../allowlistMonotonic.ts";
import legacyWebTimerAllowlist from "../legacy-web-timer-allowlist.json" with { type: "json" };
import { createOxlintRuleHarness } from "../test/utils.ts";

const webComponent = createOxlintRuleHarness("t3code/no-imperative-timers-in-web", {
  filename: "apps/web/src/components/Foo.tsx",
});
const webTest = createOxlintRuleHarness("t3code/no-imperative-timers-in-web", {
  filename: "apps/web/src/components/Foo.test.tsx",
});
const webTestDir = createOxlintRuleHarness("t3code/no-imperative-timers-in-web", {
  filename: "apps/web/src/test/helper.ts",
});

describe("t3code/no-imperative-timers-in-web", () => {
  webComponent.invalid(
    "rejects bare imperative timer calls",
    "setTimeout(() => {}, 10); setInterval(() => {}, 10); requestAnimationFrame(() => {}); requestIdleCallback(() => {});",
    (output) => {
      assert.match(output, /Avoid imperative timers in web UI code/);
      assert.equal(output.match(/no-imperative-timers-in-web/g)?.length, 4);
    },
  );
  webComponent.invalid(
    "rejects window, globalThis, and self timer member calls",
    "window.setTimeout(() => {}, 10); globalThis.setInterval(() => {}, 10); window.requestAnimationFrame(() => {}); globalThis.requestIdleCallback(() => {}); self.setTimeout(() => {}, 10);",
    (output) => {
      assert.match(output, /Avoid imperative timers in web UI code/);
      assert.equal(output.match(/no-imperative-timers-in-web/g)?.length, 5);
    },
  );
  webComponent.valid(
    "allows non-timer calls and custom object methods",
    'clearTimeout(1); clearInterval(1); cancelAnimationFrame(1); scheduler.setTimeout(() => {}, 10); const key = "log" as const; window[key]();',
  );
  webTest.valid(
    "ignores web test files",
    "setTimeout(() => {}, 10); window.requestAnimationFrame(() => {}); globalThis.setInterval(() => {}, 10); requestIdleCallback(() => {});",
  );
  webTestDir.valid("ignores web test directories", "setTimeout(() => {}, 10);");
});

describe("legacy-web-timer-allowlist monotonic lock", () => {
  it.effect("stays at or below the frozen ceiling with unique sorted existing paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = path.join(import.meta.dirname, "..", "..");
      assert.isAtMost(legacyWebTimerAllowlist.length, LEGACY_WEB_TIMER_ALLOWLIST_CEILING);
      assert.equal(new Set(legacyWebTimerAllowlist).size, legacyWebTimerAllowlist.length);
      assert.deepStrictEqual(legacyWebTimerAllowlist, [...legacyWebTimerAllowlist].toSorted());
      const missing: Array<string> = [];
      for (const entry of legacyWebTimerAllowlist) {
        if (!(yield* fs.exists(path.join(repoRoot, entry)))) missing.push(entry);
      }
      assert.deepStrictEqual(missing, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
