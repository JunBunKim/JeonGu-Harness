import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type BotTeamSettings,
  botTeamSettingsFile,
  renderBotTeamProfiles,
  validateBotTeamSettings,
} from "@t3tools/shared/botTeamSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AcceptanceStore from "./botTeamAcceptanceStore.ts";
import { makeRequireBotsOn } from "./botsGate.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";
import { writeWorkspaceTeamFiles } from "./workflowTeamSetupWriteFs.ts";

export type BotTeamVerification = { readonly revision: string } & (
  | { readonly status: "none" }
  | { readonly status: "changed"; readonly reasons: ReadonlyArray<string> }
  | {
      readonly status: "accepted";
      readonly settings: BotTeamSettings;
      readonly checkFiles: ReadonlyArray<AcceptanceStore.CheckFile>;
    }
);

export class BotTeamAcceptance extends Context.Service<
  BotTeamAcceptance,
  {
    /** Saves the settings a person just reviewed and trusts them on this computer only. */
    readonly accept: (input: {
      readonly projectId: ProjectId;
      readonly settings: unknown;
      /** The revision that was on screen. */
      readonly expectedRevision: string;
      readonly reviewedCheckFiles: ReadonlyArray<AcceptanceStore.CheckFile>;
    }) => Effect.Effect<BotTeamVerification, RoomDomainError>;
    /** Whether the project's live team is still exactly what was accepted, paused bots aside. */
    readonly verify: (projectId: ProjectId) => Effect.Effect<BotTeamVerification, RoomDomainError>;
  }
>()("t3/jeongu/BotTeamAcceptance") {}

type Workspace = { readonly id: ProjectId; readonly root: string };

const fail = (problem: string) => Effect.fail(new RoomDomainError({ problem }));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byPath = (files: ReadonlyArray<AcceptanceStore.CheckFile>) =>
  files.map((file) => [file.path, file.sha256]).toSorted(([a = ""], [b = ""]) => (a < b ? -1 : 1));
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
    return yield* WorkflowTeamSetup.trySetupOp(
      "readTeamPaths",
      id,
      () => AcceptanceStore.readTeamPaths(root, settings, roots),
      "Could not read the team's check files.",
    );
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
    const reasons = [...problems];
    if (!live.settings.ok) reasons.push(`team/settings.json: ${live.settings.problem}`);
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
    for (const { path, sha256 } of checkFiles)
      if (accepted.checkFiles.find((file) => file.path === path)?.sha256 !== sha256)
        reasons.push(`Check file "${path}" changed.`);
    return result(
      reasons.length > 0
        ? { status: "changed", reasons, revision }
        : { status: "accepted", settings, checkFiles, revision },
    );
  });

  return BotTeamAcceptance.of({
    verify: Effect.fn("BotTeamAcceptance.verify")(function* (projectId) {
      return (yield* teamSetup.withWorkspace(projectId, inspect)).verification;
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
            contents: live.bots[botId]?.paused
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
            profiles: Object.fromEntries(
              profiles.map((p) => [p.botId, AcceptanceStore.profileDigest(p.contents)]),
            ),
          });
          return (yield* inspect(workspace)).verification;
        }),
      );
    }),
  });
});

export const layer = Layer.effect(BotTeamAcceptance, make);
