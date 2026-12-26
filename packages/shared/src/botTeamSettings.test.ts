import { describe, expect, it } from "vite-plus/test";

import {
  botTeamSettingsFile,
  parseBotTeamSettings,
  renderBotTeamProfiles,
  validateBotTeamSettings,
} from "./botTeamSettings.ts";

const effort = (id: string) => [{ id, value: "high" }];
const maker = { id: "writer", name: "Writer", job: "Drafts posts", writeRoots: ["drafts/posts"] };
const check = {
  mode: "scoped_copy",
  command: "node",
  args: ["checks/run.mjs", "--strict"],
  files: ["checks/run.mjs"],
  roots: ["drafts"],
};
const settings = {
  version: 1,
  coordinator: { preset: "default" },
  makers: [maker],
  check,
  reviewer: {
    enabled: true,
    model: { instanceId: "codex", model: "gpt-6.3-astra", options: effort("reasoningEffort") },
  },
};
const without = (value: object, key: string) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const withCheck = (patch: object) => ({ ...settings, check: { ...check, ...patch } });
const withReviewer = (instanceId: string, model: string) => ({
  ...settings,
  reviewer: { enabled: true, model: { instanceId, model } },
});
const withMaker = (patch: object) => ({ ...settings, makers: [{ ...maker, ...patch }] });

describe("botTeamSettings", () => {
  it("round-trips valid settings through the saved file and its profiles", () => {
    const model = {
      instanceId: "claudeAgent",
      model: "claude-opus-5-6",
      options: effort("effort"),
    };
    const team = { ...withMaker({ model }), check: { ...check, files: ["checks\\run.mjs"] } };
    const parsed = parseBotTeamSettings(JSON.stringify(team));
    expect(parsed).toEqual({ ok: true, value: { ...settings, makers: [{ ...maker, model }] } });
    if (!parsed.ok) return;
    const file = botTeamSettingsFile(parsed.value);
    expect(file.rel).toBe("team/settings.json");
    expect(parseBotTeamSettings(file.contents)).toEqual(parsed);
    const profiles = renderBotTeamProfiles(parsed.value);
    expect(profiles.map((p) => p.rel)).toEqual([
      "team/coordinator/profile.json",
      "team/writer/profile.json",
    ]);
    expect(JSON.parse(profiles[1]!.contents)).toMatchObject({
      model,
      promotionRoots: ["drafts/posts"],
    });
  });

  // Each row is a team that would otherwise run with a rule missing, loosened or guessed.
  it.each<[string, unknown, RegExp]>([
    ["unknown version", { ...settings, version: 2 }, /version this app can't read/],
    ["missing version", without(settings, "version"), /version/],
    ["missing check args", { ...settings, check: without(check, "args") }, /args/],
    ["misspelled field", withCheck({ root: ["drafts"] }), /root/],
    ["no makers", { ...settings, makers: [] }, /between 1 and 6/],
    ["no check command", withCheck({ command: " " }), /need a check command/],
    ["argument the run would alter", withCheck({ args: ["run", " "] }), /can't be blank/],
    ["no check files", withCheck({ files: [] }), /at least one check file/],
    ["empty copy roots", withCheck({ roots: [] }), /at least one copy root/],
    ["check file outside", withCheck({ files: ["../run.mjs"] }), /inside the project/],
    ["check file in .git", withCheck({ files: ["sub/.GIT/hooks/x"] }), /inside the project/],
    ["check file in team", withCheck({ files: ["Team/settings.json"] }), /inside the project/],
    ["copy root in .jeongu", withCheck({ roots: [".jeongu"] }), /Copy root/],
    ["maker writes to team", withMaker({ writeRoots: ["team/writer"] }), /can't write inside/],
    ["maker writes to .git", withMaker({ writeRoots: [".git"] }), /unsafe writeRoot/],
    [
      "maker off Claude",
      withMaker({ model: { instanceId: "codex", model: "gpt-6.3-astra" } }),
      /must run on Claude/,
    ],
    ["blank model", withMaker({ model: { instanceId: "claudeAgent", model: " " } }), /model/],
    [
      "model options that would be dropped",
      withMaker({
        model: { instanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: 3 } },
      }),
      /options/,
    ],
    [
      "same-family reviewer",
      withReviewer("antigravity", "claude-opus-5-6"),
      /different model family/,
    ],
    ["reviewer named by tier", withReviewer("antigravity", "opus-5-6"), /different model family/],
    ["reviewer of unknown family", withReviewer("custom", "mystery-1"), /different model family/],
  ])("refuses %s", (_name, input, problem) => {
    expect(validateBotTeamSettings(input)).toEqual({
      ok: false,
      problem: expect.stringMatching(problem),
    });
  });

  it("refuses text that is not JSON", () => {
    expect(parseBotTeamSettings("{").ok).toBe(false);
  });
});
