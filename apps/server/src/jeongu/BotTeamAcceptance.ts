import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  BotTeamCheckFile,
  BotTeamVerification,
  WorkflowAcceptBotTeamInput,
  WorkflowInspectBotTeamInput,
  WorkflowInspectBotTeamResult,
  WorkflowSetBotPausedInput,
  WorkflowSetBotPausedResult,
  WorkflowRestoreRetiredBotInput,
  WorkflowRestoreRetiredBotResult,
  WorkflowRetireBotInput,
  WorkflowRetireBotResult,
} from "@t3tools/contracts/workflow";
import {
  type BotTeamSettings,
  botTeamSettingsFile,
  REVIEWER_FAMILY_PROBLEM,
  renderBotTeamProfiles,
  validateBotTeamSettings,
} from "@t3tools/shared/botTeamSettings";
import { ARCHIVE_ID_PATTERN } from "@t3tools/shared/teamBlueprint";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { modelFamilyOf } from "../workflows/WorkflowAgents.ts";
import * as AcceptanceStore from "./botTeamAcceptanceStore.ts";
import { makeRequireBotsOn } from "./botsGate.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";
import { isSafeBotId } from "./workflowTeamSetupScanFs.ts";
import {
  commitRestoreWorkspaceRetiredBot,
  commitWithTeamFiles,
  prepareRestoreWorkspaceRetiredBot,
  retireWorkspaceBot,
  setWorkspaceBotPaused,
  writeWorkspaceTeamFiles,
} from "./workflowTeamSetupWriteFs.ts";

export class BotTeamAcceptance extends Context.Service<
  BotTeamAcceptance,
  {
    /** Saves the settings a person just reviewed and trusts them on this computer only. */
    readonly accept: (
      input: WorkflowAcceptBotTeamInput,
    ) => Effect.Effect<BotTeamVerification, RoomDomainError>;
    /** {@link verify}, and what a person must review before accepting `settings`. */
    readonly inspect: (
      input: WorkflowInspectBotTeamInput,
    ) => Effect.Effect<WorkflowInspectBotTeamResult, RoomDomainError>;
    /** Stops or resumes new work for one maker, leaving the team accepted. */
    readonly setBotPaused: (
      input: WorkflowSetBotPausedInput,
    ) => Effect.Effect<WorkflowSetBotPausedResult, RoomDomainError>;
    /** Whether the project's live team is still exactly what was accepted, paused bots aside. */
    readonly verify: (projectId: ProjectId) => Effect.Effect<BotTeamVerification, RoomDomainError>;
    /**
     * Archives a bot and takes it out of the settings. The rest of the team stays accepted only if
     * all of it was accepted just before.
     */
    readonly retireBot: (
      input: WorkflowRetireBotInput,
    ) => Effect.Effect<WorkflowRetireBotResult, RoomDomainError>;
    /** Puts an archived bot and its settings back. The team then waits for a new acceptance. */
    readonly restoreRetiredBot: (
      input: WorkflowRestoreRetiredBotInput,
    ) => Effect.Effect<WorkflowRestoreRetiredBotResult, RoomDomainError>;
  }
>()("t3/jeongu/BotTeamAcceptance") {}

type Workspace = { readonly id: ProjectId; readonly root: string };

const fail = (problem: string) => Effect.fail(new RoomDomainError({ problem }));
const requireMakerId = (raw: string) => {
  const botId = raw.trim();
  if (!isSafeBotId(botId)) return fail("Invalid botId.");
  // Nothing routes work without it, so pausing or retiring it could only break the team.
  return botId === "coordinator"
    ? fail("A team can't run without its coordinator.")
    : Effect.succeed(botId);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byPath = (files: ReadonlyArray<BotTeamCheckFile>) =>
  files
    .map((file) => [file.path, file.sha256])
    .toSorted(([a = ""], [b = ""]) => (a < b ? -1 : a > b ? 1 : 0));
const withoutMaker = (settings: BotTeamSettings, botId: string): BotTeamSettings => ({
  ...settings,
  makers: settings.makers.filter((maker) => maker.id !== botId),
});
const SETTINGS_PARTS = {
  coordinator: "The coordinator",
  makers: "The makers",
  check: "The check",
  reviewer: "The reviewer",
} as const;

const make = Effect.gen(function* () {
  const teamSetup = yield* WorkflowTeamSetup.WorkflowTeamSetup;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const store = yield* AcceptanceStore.makeAcceptanceStore;
  const requireBotsOn = yield* makeRequireBotsOn;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const readPaths = Effect.fn("BotTeamAcceptance.readPaths")(function* (
    { id, root }: Workspace,
    settings: BotTeamSettings,
  ) {
    const rows = yield* projects
      .list({})
      .pipe(
        Effect.mapError(
          (cause) => new RoomDomainError({ problem: "Could not read the project list.", cause }),
        ),
      );
    const roots = rows.map((row) => row.workspaceRoot);
    const paths = yield* WorkflowTeamSetup.trySetupOp(
      "readTeamPaths",
      id,
      () => AcceptanceStore.readTeamPaths(root, settings, roots),
      "Could not read the team's check files.",
    );
    const reviewer = settings.reviewer.model;
    if (!reviewer) return paths;
    const { providerInstances } = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new RoomDomainError({ problem: "Could not read the providers.", cause }),
      ),
    );
    const { instanceId, model } = reviewer;
    // Any provider can be saved under any name, so the name alone doesn't show what it runs.
    const driver = Object.entries(providerInstances).find(([id]) => id === instanceId)?.[1].driver;
    const family = modelFamilyOf(driver, instanceId, model);
    if (driver !== "claudeAgent" && family !== null && family !== "claude") return paths;
    return { ...paths, problems: [...paths.problems, REVIEWER_FAMILY_PROBLEM] };
  });

  const inspect = Effect.fn("BotTeamAcceptance.inspect")(function* (workspace: Workspace) {
    const live = yield* WorkflowTeamSetup.trySetupOp(
      "readLiveTeam",
      workspace.id,
      () => AcceptanceStore.readLiveTeam(workspace.root),
      "Could not read the project's team folder.",
    );
    const { accepted, digest } = yield* store.read(workspace);
    const revision = AcceptanceStore.sha256(`${live.digest}\n${digest}`);
    const result = (verification: BotTeamVerification) => ({ live, accepted, verification });
    if (accepted === null) return result({ status: "none", revision });
    if (accepted === "unreadable") {
      const reasons = ["This computer's record of the accepted team can't be read."];
      return result({ status: "changed", reasons, revision });
    }
    const { settings, profiles } = accepted;
    const { checkFiles, problems } = yield* readPaths(workspace, settings);
    const reasons = accepted.pending ? [accepted.pending, ...problems] : [...problems];
    if (!live.settings) reasons.push("team/settings.json is missing.");
    else if (!live.settings.ok) reasons.push(`team/settings.json: ${live.settings.problem}`);
    else
      for (const [part, label] of Object.entries(SETTINGS_PARTS)) {
        const key = part as keyof typeof SETTINGS_PARTS;
        if (!same(live.settings.value[key], settings[key]))
          reasons.push(`${label} changed in team/settings.json.`);
      }
    const roster = ["coordinator", ...settings.makers.map((maker) => maker.id)];
    for (const id of roster)
      if (!profiles[id] || live.bots[id]?.digest !== profiles[id])
        reasons.push(`team/${id}/profile.json changed or is missing.`);
    for (const id of Object.keys(live.bots))
      if (!roster.includes(id)) reasons.push(`team/${id} is not part of the accepted team.`);
    if (!same(byPath(checkFiles), byPath(accepted.checkFiles))) {
      const hashes = new Map(checkFiles.map((file) => [file.path, file.sha256]));
      const drifted = accepted.checkFiles.filter((file) => hashes.get(file.path) !== file.sha256);
      for (const { path } of drifted) reasons.push(`Check file "${path}" changed or is missing.`);
      if (drifted.length === 0) reasons.push("The check files are not the ones accepted.");
    }
    return result(
      reasons.length > 0
        ? { status: "changed", reasons, revision }
        : { status: "accepted", settings, checkFiles, revision },
    );
  });

  /** The live settings a lifecycle change edits, and a way to withdraw this computer's acceptance. */
  const openTeam = Effect.fn("BotTeamAcceptance.openTeam")(function* (workspace: Workspace) {
    const { live, accepted, verification } = yield* inspect(workspace);
    if (live.settings && !live.settings.ok)
      return yield* fail(`Fix team/settings.json first: ${live.settings.problem}`);
    const record = accepted === "unreadable" ? null : accepted;
    return {
      settings: live.settings?.value ?? null,
      accepted: verification.status === "accepted" ? record : null,
      withdraw: (pending: string) =>
        record ? store.write(workspace, { ...record, pending }) : Effect.void,
    };
  });

  return BotTeamAcceptance.of({
    verify: Effect.fn("BotTeamAcceptance.verify")(function* (projectId) {
      return (yield* teamSetup.withWorkspace(projectId, inspect)).verification;
    }),

    inspect: Effect.fn("BotTeamAcceptance.inspectTeam")(function* ({ projectId, settings }) {
      const proposal = settings === undefined ? null : validateBotTeamSettings(settings);
      return yield* teamSetup.withWorkspace(
        projectId,
        Effect.fnUntraced(function* (workspace) {
          const { live, verification } = yield* inspect(workspace);
          const team = {
            verification,
            ...(live.settings?.ok ? { liveSettings: live.settings.value } : {}),
          };
          if (proposal?.ok) return { ...team, ...(yield* readPaths(workspace, proposal.value)) };
          return { ...team, checkFiles: [], problems: proposal ? [proposal.problem] : [] };
        }),
      );
    }),

    setBotPaused: Effect.fn("BotTeamAcceptance.setBotPaused")(function* (input) {
      yield* requireBotsOn;
      const { projectId, paused } = input;
      const botId = yield* requireMakerId(input.botId);
      yield* teamSetup.withWorkspace(projectId, ({ id, root }) =>
        WorkflowTeamSetup.trySetupOp(
          "setBotPaused",
          id,
          () => setWorkspaceBotPaused(root, botId, paused),
          "Could not save the bot's profile.",
        ),
      );
      return { botId, paused };
    }),

    accept: Effect.fn("BotTeamAcceptance.accept")(function* (input) {
      yield* requireBotsOn;
      const parsed = validateBotTeamSettings(input.settings);
      if (!parsed.ok) return yield* fail(parsed.problem);
      const settings = parsed.value;
      return yield* teamSetup.withWorkspace(
        input.projectId,
        Effect.fnUntraced(function* (workspace) {
          const { live, verification } = yield* inspect(workspace);
          if (verification.revision !== input.expectedRevision)
            return yield* fail("The team changed since you reviewed it. Review it again.");
          const rendered = renderBotTeamProfiles(settings);
          const unlisted = Object.keys(live.bots).find(
            (id) => !rendered.some((profile) => profile.botId === id),
          );
          if (unlisted !== undefined)
            return yield* fail(
              `"${unlisted}" is in team/ but not in these settings. Retire it first.`,
            );
          const { checkFiles, problems } = yield* readPaths(workspace, settings);
          if (problems.length > 0) return yield* fail(problems.join(" "));
          if (!same(byPath(checkFiles), byPath(input.reviewedCheckFiles)))
            return yield* fail(
              "The check files changed since you reviewed them. Review them again.",
            );

          const profiles = rendered.map(({ botId, rel, contents }) => ({
            botId,
            rel,
            // Accepting never resumes a bot that a person paused.
            contents:
              botId !== "coordinator" && live.bots[botId]?.paused
                ? `${JSON.stringify({ ...JSON.parse(contents), paused: true }, null, 2)}\n`
                : contents,
          }));
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* WorkflowTeamSetup.trySetupOp(
            "acceptTeam",
            workspace.id,
            () =>
              writeWorkspaceTeamFiles(
                workspace.root,
                [
                  ...profiles.map(({ rel, contents }) => ({ rel, contents })),
                  botTeamSettingsFile(settings),
                ],
                at,
              ),
            "Could not save the team files.",
          );
          // Recorded last: stopping before this line leaves the team unaccepted.
          yield* store.write(workspace, {
            settings,
            checkFiles,
            pending: null,
            profiles: Object.fromEntries(
              profiles.map((p) => [p.botId, AcceptanceStore.profileDigest(p.contents)]),
            ),
          });
          return (yield* inspect(workspace)).verification;
        }),
      );
    }),

    retireBot: Effect.fn("BotTeamAcceptance.retireBot")(function* (input) {
      yield* requireBotsOn;
      const botId = yield* requireMakerId(input.botId);
      return yield* teamSetup.withWorkspace(
        input.projectId,
        Effect.fnUntraced(function* (workspace) {
          const { settings, accepted, withdraw } = yield* openTeam(workspace);
          const maker = settings?.makers.find(({ id }) => id === botId) ?? null;
          const next = settings && maker && withoutMaker(settings, botId);
          if (next?.makers.length === 0)
            return yield* fail(`"${botId}" is the team's only maker. Pause it instead.`);
          const at = DateTime.formatIso(yield* DateTime.now);
          const files = next ? [botTeamSettingsFile(next)] : [];
          const retired = yield* WorkflowTeamSetup.trySetupOp(
            "retireBot",
            workspace.id,
            () =>
              commitWithTeamFiles(workspace.root, files, at, () =>
                retireWorkspaceBot(workspace.root, botId, at, maker),
              ),
            "Could not archive retired bot.",
          );
          if (accepted) {
            // Narrowed from what was accepted, never from the live files.
            const { [botId]: _retired, ...profiles } = accepted.profiles;
            const narrowed = { ...accepted, settings: withoutMaker(accepted.settings, botId) };
            yield* store.write(workspace, { ...narrowed, profiles });
          } else yield* withdraw(`"${botId}" was retired while the team had other changes.`);
          return retired;
        }),
      );
    }),

    restoreRetiredBot: Effect.fn("BotTeamAcceptance.restoreRetiredBot")(function* (input) {
      yield* requireBotsOn;
      const archiveId = input.archiveId.trim();
      if (!ARCHIVE_ID_PATTERN.test(archiveId)) return yield* fail("Invalid archiveId.");
      return yield* teamSetup.withWorkspace(
        input.projectId,
        Effect.fnUntraced(function* (workspace) {
          const prep = yield* WorkflowTeamSetup.trySetupOp(
            "prepareRestore",
            workspace.id,
            () => prepareRestoreWorkspaceRetiredBot(workspace.root, archiveId),
            "Could not validate retired bot archive.",
          );
          if (prep.botId === "coordinator")
            return yield* fail("An archive can't replace the team's coordinator.");
          const { settings, withdraw } = yield* openTeam(workspace);
          const files: Array<ReturnType<typeof botTeamSettingsFile>> = [];
          if (settings && prep.man.maker && !settings.makers.some(({ id }) => id === prep.botId)) {
            const makers = [...settings.makers, prep.man.maker];
            const next = validateBotTeamSettings({ ...settings, makers });
            if (!next.ok) return yield* fail(`Can't restore "${prep.botId}": ${next.problem}`);
            files.push(botTeamSettingsFile(next.value));
          }
          // First, so stopping midway never leaves a restored bot accepted.
          yield* withdraw(`"${prep.botId}" was restored. Review and accept the team.`);
          const at = DateTime.formatIso(yield* DateTime.now);
          return yield* WorkflowTeamSetup.trySetupOp(
            "restoreBot",
            workspace.id,
            () =>
              commitWithTeamFiles(workspace.root, files, at, () =>
                commitRestoreWorkspaceRetiredBot(prep, at),
              ),
            "Could not restore retired bot archive.",
          );
        }),
      );
    }),
  });
});

export const layer = Layer.effect(BotTeamAcceptance, make);
