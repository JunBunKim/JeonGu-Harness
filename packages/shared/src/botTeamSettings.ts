import { BotTeamSettings } from "@t3tools/contracts/workflow";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { normWriteRoot, renderTeamProfiles, validateTeamBlueprint } from "./teamBlueprint.ts";

export { BotTeamSettings };

export const BOT_TEAM_SETTINGS_PATH = "team/settings.json";
const MAX_CHECK_PATHS = 50;
export const REVIEWER_FAMILY_PROBLEM =
  "The reviewer must use a known, different model family from the Claude makers.";

export type BotTeamSettingsResult =
  | { readonly ok: true; readonly value: BotTeamSettings }
  | { readonly ok: false; readonly problem: string };

const refuse = (problem: string): BotTeamSettingsResult => ({ ok: false, problem });
// An unknown field is refused, so a typo never becomes a silent default.
const decode = Schema.decodeUnknownResult(BotTeamSettings, { onExcessProperty: "error" });
// The server repeats this against the provider that `instanceId` is configured to run.
const isKnownNonClaude = ({ instanceId, model }: { instanceId: string; model: string }) => {
  const name = `${instanceId}/${model}`;
  return (
    !/claude|anthropic|opus|sonnet|haiku/i.test(name) &&
    /codex|openai|gemini|google|antigravity|\/(?:gpt-|o[134](?:$|[-._]))/i.test(name)
  );
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `raw` with forward slashes when it is a safe project path outside `.git`, `.jeongu` and `team/`. */
export const normalizeTeamPath = (raw: string): string | null => {
  const path = normWriteRoot(raw);
  return path === null || /^team(?:\/|$)/i.test(path) ? null : path;
};

const normalizeCheckPaths = (label: string, raw: ReadonlyArray<string>) => {
  const paths = new Set<string>();
  for (const entry of raw) {
    const path = normalizeTeamPath(entry);
    if (path === null)
      return `${label} "${entry}" must be a plain path inside the project, outside .git, .jeongu and team.`;
    paths.add(path);
  }
  return paths.size > MAX_CHECK_PATHS
    ? `List at most ${MAX_CHECK_PATHS} entries under ${label.toLowerCase()}s.`
    : [...paths];
};

/** Parses untrusted settings into their one canonical form, or says in plain words what is wrong. */
export function validateBotTeamSettings(input: unknown): BotTeamSettingsResult {
  if (!isRecord(input)) return refuse("Team settings must be a JSON object.");
  if (input.version !== undefined && input.version !== 1)
    return refuse("Team settings use a version this app can't read. It reads version 1.");
  const decoded = decode(input);
  if (Result.isFailure(decoded))
    return refuse(`Team settings are invalid: ${decoded.failure.message.slice(0, 300)}`);
  const { coordinator, makers, check, reviewer } = decoded.success;

  if (!check.command.trim()) return refuse("Team settings need a check command.");
  const base = validateTeamBlueprint({
    coordinatorPreset: coordinator.preset,
    makers,
    blindCriticEnabled: reviewer.enabled,
    cliCheckCommand: check.command,
    cliCheckArgs: check.args,
  });
  if (!base.ok) return refuse(base.problem);
  // The check runs these exact words, so a value the shared rules would trim is refused instead.
  if ([check.command, ...check.args].some((word) => !word || word !== word.trim()))
    return refuse("The check command and its arguments can't be blank or start or end in spaces.");

  for (const [index, maker] of base.value.makers.entries()) {
    const root = maker.writeRoots.find((r) => normalizeTeamPath(r) === null);
    if (root !== undefined) return refuse(`Maker "${maker.id}" can't write inside "${root}".`);
    const model = makers[index]?.model;
    if (model && model.instanceId !== "claudeAgent")
      return refuse(
        `Maker "${maker.id}" must run on Claude (claudeAgent), where its write limits are enforced.`,
      );
  }
  if (reviewer.model && !isKnownNonClaude(reviewer.model)) return refuse(REVIEWER_FAMILY_PROBLEM);

  if (check.files.length === 0) return refuse("List at least one check file.");
  const files = normalizeCheckPaths("Check file", check.files);
  if (typeof files === "string") return refuse(files);
  if (check.roots?.length === 0)
    return refuse("List at least one copy root, or leave copy roots out to copy the project.");
  const roots = check.roots && normalizeCheckPaths("Copy root", check.roots);
  if (typeof roots === "string") return refuse(roots);

  return {
    ok: true,
    value: {
      version: 1,
      coordinator: { preset: coordinator.preset },
      makers: base.value.makers.map((maker, index) => {
        const model = makers[index]?.model;
        return model ? { ...maker, model } : maker;
      }),
      check: {
        mode: check.mode,
        command: check.command,
        args: check.args,
        files,
        ...(roots ? { roots } : {}),
      },
      reviewer: {
        enabled: reviewer.enabled,
        ...(reviewer.model ? { model: reviewer.model } : {}),
      },
    },
  };
}

export function parseBotTeamSettings(text: string): BotTeamSettingsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse("Team settings are not valid JSON.");
  }
  return validateBotTeamSettings(parsed);
}

export const botTeamSettingsFile = (settings: BotTeamSettings) => ({
  rel: BOT_TEAM_SETTINGS_PATH,
  contents: `${JSON.stringify(settings, null, 2)}\n`,
});

/** The profile of the coordinator and of every maker, ready to save. */
export const renderBotTeamProfiles = (settings: BotTeamSettings) =>
  renderTeamProfiles(settings.coordinator.preset, settings.makers).map((profile) => ({
    botId: profile.botId,
    rel: profile.relativePath,
    contents: profile.contents,
  }));
