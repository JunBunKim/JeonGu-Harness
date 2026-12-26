import { describe, expect, it } from "vite-plus/test";
import {
  appendMissingGitignoreEntries,
  ARCHIVE_ID_PATTERN,
  computeUnifiedLineDiff,
  renderTeamBlueprint,
  SETUP_GITIGNORE_ENTRIES,
  validateTeamBlueprint,
} from "./teamBlueprint.ts";

const mk = (id: string, writeRoots: string[]) => [{ id, name: "Bot", job: "x", writeRoots }];

describe("teamBlueprint", () => {
  it("validates maker ids, writeRoots, CLI-before-critic, and Windows path safety fail-closed", () => {
    const base = { coordinatorPreset: "default" as const, blindCriticEnabled: false };
    for (const bad of [
      { makers: mk("coordinator", ["out"]) },
      { makers: mk("con", ["out"]) },
      { makers: mk("writer", ["../escape"]) },
      { makers: mk("writer", [".git/hooks"]) },
      { makers: mk("writer", ["drafts"]), blindCriticEnabled: true },
      { makers: mk("writer", ["drafts"]), blindCriticEnabled: true, cliCheckCommand: "vp\nrm" },
    ])
      expect(validateTeamBlueprint({ ...base, ...bad })).toMatchObject({ ok: false });
    expect(ARCHIVE_ID_PATTERN.test("20261220T120000Z-copywriter")).toBe(true);
    for (const id of ["foo.", "con", "CON.bak", "nul", "com1", "lpt9.json"])
      expect(ARCHIVE_ID_PATTERN.test(id)).toBe(false);
    expect(() => renderTeamBlueprint("con", { ...base, makers: mk("writer", ["drafts"]) })).toThrow(
      /Invalid workflow name/,
    );
  });

  it("renders parsed team.json, isolated maker profiles, and honest enforcement copy", () => {
    const valid = validateTeamBlueprint({
      coordinatorPreset: "fast-gemini",
      makers: mk("writer", ["drafts/ig"]),
      blindCriticEnabled: true,
      cliCheckCommand: "vp",
      cliCheckArgs: ["run", "check"],
    });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    const r = renderTeamBlueprint("demo-team", valid.value);
    const [coord, writer] = r.profiles.map((p) => JSON.parse(p.contents));
    expect([r.workflowFileName, JSON.parse(r.teamJson), r.profiles.map((p) => p.botId)]).toEqual([
      "demo-team.ts",
      { teamWorkflow: "demo-team" },
      ["coordinator", "writer"],
    ]);
    expect(coord).toMatchObject({
      id: "coordinator",
      primary: true,
      model: { instanceId: "antigravity", model: "gemini-4-neon" },
    });
    expect(writer).toMatchObject({
      id: "writer",
      primary: false,
      writeRoots: [".jeongu/bot-staging/<runId>/"],
      promotionRoots: ["drafts/ig"],
      model: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
    });
    const summary = r.permissionSummary.join("\n");
    expect(
      summary.includes("Detect-and-stop") && summary.includes("drafts/ is never ignored"),
    ).toBe(true);
  });

  it("appends only missing setup entries to .gitignore and computes full line diffs", () => {
    const res = appendMissingGitignoreEntries("node_modules/\n.jeongu/bot-staging/\n");
    expect(res.added).toEqual([
      ".jeongu/bot-backup/",
      ".jeongu/room-log.ndjson",
      "team/*/thread.json",
    ]);
    expect(res.nextContents).toBe(
      "node_modules/\n.jeongu/bot-staging/\n.jeongu/bot-backup/\n.jeongu/room-log.ndjson\nteam/*/thread.json\n",
    );
    expect(
      res.nextContents.includes("drafts/") ||
        SETUP_GITIGNORE_ENTRIES.some((e: string) => e === "drafts/"),
    ).toBe(false);
    expect(appendMissingGitignoreEntries(res.nextContents).added).toEqual([]);
    const fmt = (a: string | null, b: string) =>
      computeUnifiedLineDiff(a, b).map((l) => `${l.kind}:${l.text}`);
    expect(fmt(null, "a\nb")).toEqual(["add:a", "add:b"]);
    expect(fmt("a\nold\nc", "a\nnew\nc")).toEqual(["same:a", "remove:old", "add:new", "same:c"]);
  });
});
