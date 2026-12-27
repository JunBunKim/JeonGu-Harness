import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTeamSettings, TeamSetupProposal } from "@t3tools/contracts/workflow";
import { validateBotTeamSettings } from "@t3tools/shared/botTeamSettings";
import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { buildTeamSetupAnswerInput, buildTeamSetupProposalView } from "./teamSetupProposal.ts";

const setupChat = ThreadId.make("setup-chat");
const writer = { id: "writer", name: "Writer", job: "Draft copy", writeRoots: ["drafts"] };
const editor = { id: "editor", name: "Editor", job: "Tidy copy", writeRoots: ["edits"] };
const settings: BotTeamSettings = {
  version: 1,
  coordinator: { preset: "default" },
  makers: [writer, editor],
  check: { mode: "scoped_copy", command: "node", args: ["check.mjs"], files: ["check.mjs"] },
  reviewer: { enabled: false },
};
const proposal = (overrides: Partial<TeamSetupProposal> = {}): TeamSetupProposal => ({
  proposalId: "p1",
  originatingThreadId: setupChat,
  projectId: ProjectId.make("project"),
  summary: "A writing team",
  beforeSettings: settings,
  proposedSettings: settings,
  enforcementBadges: [],
  directDraftWarning: null,
  checkFiles: [{ path: "check.mjs", sha256: "0123456789abcdef".repeat(4) }],
  expectedRevision: "rev-1",
  status: "pending",
  ...overrides,
});
const view = (
  overrides: Partial<TeamSetupProposal> = {},
  options: Partial<Parameters<typeof buildTeamSetupProposalView>[1]> = {},
) =>
  buildTeamSetupProposalView(proposal(overrides), {
    currentThreadId: setupChat,
    canAccept: true,
    botsEnabled: true,
    ...options,
  });

describe("buildTeamSetupProposalView", () => {
  it("offers both answers in the chat that asked, and names why each is closed elsewhere", () => {
    const open = { canAnswer: true, declineDisabledReason: null, statusLabel: "Pending review" };
    expect(view()).toMatchObject({ ...open, isInherited: false, acceptDisabledReason: null });
    const inherited = view({}, { currentThreadId: ThreadId.make("fork"), botsEnabled: false });
    expect(inherited).toMatchObject({ canAnswer: false, isInherited: true });
    expect(inherited.acceptDisabledReason).toMatch(/original chat/);
    expect(inherited.declineDisabledReason).toMatch(/original chat/);
    const botsOff = view({}, { botsEnabled: false });
    expect(botsOff).toMatchObject(open);
    expect(botsOff.acceptDisabledReason).toMatch(/^Bots are off/);
    const denied = view({}, { canAccept: false, botsEnabled: false });
    const reason = "You don't have permission to answer this proposal.";
    expect(denied).toMatchObject({ canAnswer: false, acceptDisabledReason: reason });
    expect(denied.declineDisabledReason).toBe(reason);
  });

  it("closes both answers once a proposal is resolved", () => {
    const reason = "A newer proposal replaced it.";
    const statusLabel = "Superseded by newer proposal";
    const closed = view({ status: "superseded" });
    expect(closed).toMatchObject({ canAnswer: false, statusLabel, acceptDisabledReason: reason });
    expect(closed.declineDisabledReason).toBe(reason);
  });

  it("lists the whole team when there are no readable settings to compare with", () => {
    expect(view({ beforeSettings: null }).changes).toEqual([
      "No readable team settings to compare with, so this is the whole team.",
      "Add Writer (writer): job: Draft copy; writes in: drafts; runs on: the default model",
      "Add Editor (editor): job: Tidy copy; writes in: edits; runs on: the default model",
      "Coordinator: Default (Claude)",
      "Check runs: In a temporary copy of the project",
      "Check command: node check.mjs",
      "Check files: check.mjs",
      "Folders copied for the check: not limited",
      "Cross-family reviewer: off",
      "Reviewer runs on: the default model",
    ]);
  });

  it("shows every setting an update changes", () => {
    const options = [{ id: "effort", value: "high" }];
    const model = { instanceId: "claudeAgent", model: "claude-opus-5-6", options };
    const proposedSettings: BotTeamSettings = {
      version: 1,
      coordinator: { preset: "fast-gemini" },
      makers: [
        { ...writer, name: "Author", job: "Write posts", writeRoots: ["drafts", "copy"], model },
        { id: "artist", name: "Artist", job: "Draw", writeRoots: ["art work"] },
      ],
      check: {
        mode: "direct_draft",
        command: "node",
        args: ["check.mjs", "a b"],
        files: ["check.mjs", "rules.json"],
        roots: ["src"],
      },
      reviewer: { enabled: true, model: { instanceId: "codex", model: "gpt-6.3-astra" } },
    };
    const directDraftWarning = "The check may pass a bad draft.";
    const warned = view({ proposedSettings, directDraftWarning });
    expect(warned.changes).toEqual([
      "Author (writer) name: Writer → Author",
      "Author (writer) job: Draft copy → Write posts",
      "Author (writer) writes in: drafts → drafts, copy",
      "Author (writer) runs on: the default model → claudeAgent/claude-opus-5-6 (effort: high)",
      'Add Artist (artist): job: Draw; writes in: "art work"; runs on: the default model',
      "Remove Editor (editor)",
      "Coordinator: Default (Claude) → Fast (Gemini)",
      "Check runs: In a temporary copy of the project → In your project folder, only told where the draft is",
      'Check command: node check.mjs → node check.mjs "a b"',
      "Check files: check.mjs → check.mjs, rules.json",
      "Folders copied for the check: not limited → src",
      "Cross-family reviewer: off → on",
      "Reviewer runs on: the default model → codex/gpt-6.3-astra",
    ]);
    expect(warned.directDraftWarning).toBe(directDraftWarning);
    expect(warned.checkModeLabel).toBe("In your project folder, only told where the draft is");
  });

  it("never calls a changed team unchanged", () => {
    expect(view().changes).toEqual(["No changes to the team settings."]);
    const changes = (after: Partial<BotTeamSettings>, before: Partial<BotTeamSettings> = {}) =>
      view({
        beforeSettings: { ...settings, ...before },
        proposedSettings: { ...settings, ...after },
      }).changes;
    const check = (...args: string[]) => ({ check: { ...settings.check, args } });
    expect(changes(check("a b"), check("a", "b"))).toEqual([
      'Check command: node a b → node "a b"',
    ]);
    const order = "Bot order: writer, editor → editor, writer";
    expect(changes({ makers: [editor, writer] })).toEqual([order]);
    const model = { instanceId: "codex", model: "gpt-6.3-astra" };
    expect(changes({ reviewer: { enabled: false, model } })).toHaveLength(1);

    const validated = (overrides: Partial<BotTeamSettings>): BotTeamSettings => {
      const result = validateBotTeamSettings({ ...settings, ...overrides });
      expect(result.ok).toBe(true);
      return result.ok ? result.value : settings;
    };
    const validatedChanges = (
      before: Partial<BotTeamSettings>,
      after: Partial<BotTeamSettings>,
      resolve?: M,
    ) =>
      view(
        { beforeSettings: validated(before), proposedSettings: validated(after) },
        resolve ? { resolve } : {},
      ).changes;

    expect(
      validatedChanges(
        {
          reviewer: {
            enabled: true,
            model: { ...model, options: [{ id: "fastMode", value: "true" }] },
          },
        },
        {
          reviewer: {
            enabled: true,
            model: { ...model, options: [{ id: "fastMode", value: true }] },
          },
        },
      ),
    ).toEqual([
      'Reviewer runs on: codex/gpt-6.3-astra (fastMode: "true") → codex/gpt-6.3-astra (fastMode: true)',
    ]);
    expect(
      validatedChanges(
        {
          reviewer: {
            enabled: true,
            model: { ...model, options: [{ id: "a", value: "1, b: 2" }] },
          },
        },
        {
          reviewer: {
            enabled: true,
            model: {
              ...model,
              options: [
                { id: "a", value: "1" },
                { id: "b", value: "2" },
              ],
            },
          },
        },
      ),
    ).toEqual([
      'Reviewer runs on: codex/gpt-6.3-astra (a: "1, b: 2") → codex/gpt-6.3-astra (a: 1, b: 2)',
    ]);
    expect(
      validatedChanges(
        {
          reviewer: {
            enabled: true,
            model: { instanceId: "codex", model: "gpt-6.3-astra (effort: high)" },
          },
        },
        {
          reviewer: {
            enabled: true,
            model: { ...model, options: [{ id: "effort", value: "high" }] },
          },
        },
      ),
    ).toEqual([
      'Reviewer runs on: codex/"gpt-6.3-astra (effort: high)" → codex/gpt-6.3-astra (effort: high)',
    ]);
    expect(
      validatedChanges(
        { reviewer: { enabled: true, model: { instanceId: "codex/a", model: "gpt-6.3-astra" } } },
        { reviewer: { enabled: true, model: { instanceId: "codex", model: "a/gpt-6.3-astra" } } },
      ),
    ).toEqual(['Reviewer runs on: "codex/a"/gpt-6.3-astra → codex/"a/gpt-6.3-astra"']);

    const ja: Record<string, string> = {
      "not limited": "制限なし",
      "Folders copied for the check": "チェック用にコピーするフォルダー",
      "the default model": "codex/gpt-6.3-astra",
    };
    const jaResolve: M = (message, options) => {
      const english = mSource(message, options);
      return (ja[String(english)] ?? english) as typeof english;
    };
    expect(
      validatedChanges({ check: { ...settings.check, roots: ["制限なし"] } }, {}, jaResolve),
    ).toEqual(['チェック用にコピーするフォルダー: "制限なし" → 制限なし']);
    expect(
      validatedChanges(
        { reviewer: { enabled: true } },
        { reviewer: { enabled: true, model } },
        jaResolve,
      ),
    ).toEqual(['Reviewer runs on: codex/gpt-6.3-astra → "codex"/"gpt-6.3-astra"']);
  });

  it("ranks how well each bot's limits hold and shortens check file hashes", () => {
    const tiers = ["host_enforced", "detect_and_stop", "advisory", "unsupported"] as const;
    const badge = { botId: "writer", name: "Writer", label: "Label", detail: "Detail" };
    const shown = view({ enforcementBadges: tiers.map((tier) => ({ ...badge, tier })) });
    expect(shown.enforcementBadges[0]).toEqual({ ...badge, tier: tiers[0], tone: "strong" });
    const tones = shown.enforcementBadges.map(({ tone }) => tone);
    expect(tones).toEqual(["strong", "caution", "warning", "warning"]);
    expect(shown.checkFiles).toEqual([{ path: "check.mjs", shortHash: "0123456789ab" }]);
  });
});

it("answers with the revision that was on screen", () => {
  const { originatingThreadId, projectId, proposalId, expectedRevision } = proposal();
  const answered = { originatingThreadId, projectId, proposalId, expectedRevision };
  const input = buildTeamSetupAnswerInput(proposal(), "decline");
  expect(input).toEqual({ ...answered, action: "decline" });
});
