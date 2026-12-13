import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  ClaudePluginLedger,
  claudeSkillPlugin,
  collectClaudePlugins,
} from "./claudePluginCatalog.ts";

it("lists inline, installed and synced plugins on or off, sorted by id", () => {
  const ledger = new ClaudePluginLedger();
  ledger.inline("dev@inline", "dev", false);
  ledger.installed("superpowers@market", "superpowers", true, "user", true);
  ledger.installed("project-tool@market", "project-tool", false, "project", true);
  ledger.synced("docs@synced", "docs", true, true);
  assert.deepStrictEqual(ledger.list(), [
    { id: "dev@inline", name: "dev", enabled: false, scope: "user" },
    { id: "docs@synced", name: "docs", enabled: true, scope: "user" },
    { id: "project-tool@market", name: "project-tool", enabled: false, scope: "project" },
    { id: "superpowers@market", name: "superpowers", enabled: true, scope: "user" },
  ]);
});

it("leaves out installs that are gone and synced rows Claude never wrote", () => {
  const ledger = new ClaudePluginLedger();
  ledger.installed("gone@market", "gone", true, "user", false);
  ledger.synced("unwritten@synced", "unwritten", true, false);
  assert.deepStrictEqual(ledger.list(), []);
});

it("leaves out plugins whose winning setting uses an extended format", () => {
  const ledger = new ClaudePluginLedger();
  ledger.useExtendedKeys(new Set(["dev@inline", "off@market", "Docs@synced"]));
  ledger.inline("dev@inline", "dev", true);
  // An installed plugin reads as off under an extended setting: its state is unknown.
  ledger.installed("off@market", "off", false, "user", true);
  // Synced names compare as Claude does: Unicode-normalized and case-insensitive.
  ledger.synced("docs@synced", "docs", true, true);
  ledger.installed("plain@market", "plain", false, "user", true);
  assert.deepStrictEqual(ledger.list(), [
    { id: "plain@market", name: "plain", enabled: false, scope: "user" },
  ]);
});

it("names a skill's plugin only for roots a plugin owns", () => {
  assert.deepStrictEqual(claudeSkillPlugin({ prefix: "superpowers", pluginId: "superpowers@m" }), {
    plugin: { id: "superpowers@m", name: "superpowers" },
  });
  assert.deepStrictEqual(claudeSkillPlugin({ prefix: "anthropic-skills" }), {});
  assert.deepStrictEqual(claudeSkillPlugin({}), {});
});

it.effect("pairs discovered skills with the plugins recorded while finding them", () =>
  Effect.gen(function* () {
    const catalog = yield* collectClaudePlugins((ledger) =>
      Effect.sync(() => {
        ledger.inline("dev@inline", "dev", true);
        return [{ name: "dev:review", path: "/dev/review/SKILL.md", enabled: true }];
      }),
    );
    assert.deepStrictEqual(catalog, {
      skills: [{ name: "dev:review", path: "/dev/review/SKILL.md", enabled: true }],
      plugins: [{ id: "dev@inline", name: "dev", enabled: true, scope: "user" }],
    });
  }),
);
