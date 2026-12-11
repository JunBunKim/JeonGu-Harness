import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  AntigravityPluginRegistry,
  antigravitySkillPlugin,
  collectAntigravityPlugins,
  readForListing,
} from "./antigravityPluginCatalog.ts";

it("lists registered plugins once each, on or off, sorted by folder name", () => {
  const registry = new AntigravityPluginRegistry();
  registry.add("zeta", false);
  registry.add("alpha", true);
  registry.add("alpha", false);
  assert.deepStrictEqual(registry.list(), [
    { id: "alpha", enabled: true },
    { id: "zeta", enabled: false },
  ]);
});

it("keys a plugin skill by its profile folder, and leaves other skills unowned", () => {
  assert.deepStrictEqual(antigravitySkillPlugin("demo"), { plugin: { id: "demo" } });
  assert.deepStrictEqual(antigravitySkillPlugin(undefined), {});
});

it.effect("lets a read for a plugin that is off fail quietly, and only that read", () =>
  Effect.gen(function* () {
    const failing = Effect.fail("unreadable manifest");
    assert.strictEqual(yield* readForListing(true, failing), undefined);
    assert.strictEqual(yield* readForListing(true, Effect.succeed(3)), 3);
    const exit = yield* Effect.exit(readForListing(false, failing));
    assert.isTrue(Exit.isFailure(exit));
  }),
);

it.effect("pairs discovered skills with the plugins registered while finding them", () =>
  Effect.gen(function* () {
    const catalog = yield* collectAntigravityPlugins((registry) =>
      Effect.sync(() => {
        registry.add("demo", true);
        return [{ name: "demo-skill", path: "/p/demo/SKILL.md", enabled: true }];
      }),
    );
    assert.deepStrictEqual(catalog, {
      skills: [{ name: "demo-skill", path: "/p/demo/SKILL.md", enabled: true }],
      plugins: [{ id: "demo", enabled: true }],
    });
  }),
);
