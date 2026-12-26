// oxlint-disable effecttsgo/node-builtin-import -- compares a draft's destinations with real project folders.
import * as NodePath from "node:path";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isSameOrInsideProjectPath as isInside,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type AgentModel, EFFORT_KEY } from "../workflows/WorkflowAgents.ts";
import {
  type BotDraftCheckInput,
  type BotDraftCheckResult,
  runBotDraftCheck,
} from "./botDraftCheck.ts";
import type { BotMissionBinding } from "./botDraftDelivery.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import { ensureRealRoot } from "./workflowTeamSetupScanFs.ts";

/** What a bot mission asks of this server, beyond what every workflow can. */
export class BotMissionHost extends Context.Service<
  BotMissionHost,
  {
    readonly runCheck: (input: BotDraftCheckInput) => Effect.Effect<BotDraftCheckResult>;
    /** The folder of every project here, so a draft never reaches one nested in another. */
    readonly projectRoots: Effect.Effect<ReadonlyArray<string>, RoomDomainError>;
    /** A reviewer from another family than the makers, for a team that names none. */
    readonly defaultReviewer: Effect.Effect<AgentModel, RoomDomainError>;
    /** Why these files may not go into the mission's project on this session's word, or null. */
    readonly deliveryProblem: (
      binding: BotMissionBinding,
      sessionId: string,
      targetPaths: ReadonlyArray<string>,
    ) => Effect.Effect<string | null, RoomDomainError>;
  }
>()("t3/jeongu/BotMissionHost") {}

const REVIEWERS = [
  { driver: "codex", model: "gpt-6.3-astra", effort: EFFORT_KEY.codex },
  { driver: "antigravity", model: "gemini-4-neon", effort: EFFORT_KEY.gemini },
] as const;

const orProblem = (problem: string) =>
  Effect.mapError((cause: unknown) => new RoomDomainError({ problem, cause }));

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProcessRunner.ProcessRunner;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projectRoots = projects.list({}).pipe(
    orProblem("Could not read the project list."),
    Effect.map((rows) => rows.map((row) => row.workspaceRoot)),
  );

  return BotMissionHost.of({
    runCheck: Effect.fn("BotMissionHost.runCheck")(
      runBotDraftCheck,
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    ),
    projectRoots,
    defaultReviewer: Effect.gen(function* () {
      const usable = (yield* providers.getProviders).filter(
        (one) => one.enabled && one.installed && one.availability !== "unavailable",
      );
      for (const { driver, model, effort } of REVIEWERS) {
        const found = usable.find(
          (one) => one.driver === driver && one.models.some(({ slug }) => slug === model),
        );
        if (found)
          return { instanceId: found.instanceId, model, options: [{ id: effort, value: "high" }] };
      }
      return yield* new RoomDomainError({
        problem:
          "The reviewer must not be a Claude model, and no Codex or Gemini provider is ready. Set one up, then resume this mission.",
      });
    }),
    deliveryProblem: Effect.fn("BotMissionHost.deliveryProblem")(
      function* (binding, sessionId, targetPaths) {
        const { botsEnabled } = yield* settings.getSettings.pipe(
          orProblem("Could not read whether bots are on."),
        );
        if (!botsEnabled) return "Bots are off on this server.";
        const project = yield* projects
          .get(ProjectId.make(binding.projectId))
          .pipe(orProblem("Could not read the project."));
        const root = Option.isNone(project)
          ? null
          : yield* Effect.promise(() =>
              ensureRealRoot(project.value.workspaceRoot).catch(() => null),
            );
        if (
          root === null ||
          normalizeProjectPathForComparison(root) !== binding.canonicalProjectRoot ||
          binding.environmentId !== (yield* environment.getEnvironmentId)
        )
          return "The project was moved or removed after this mission started.";
        // A project can be added inside this one at any time, and its files are not this team's.
        const nested = (yield* Effect.forEach(yield* projectRoots, (other) =>
          Effect.promise(() => ensureRealRoot(other).catch(() => other)),
        )).filter((other) => isInside(root, other) && !isInside(other, root));
        const taken = targetPaths.find((path) =>
          nested.some((other) => isInside(other, NodePath.join(root, path))),
        );
        if (taken !== undefined) return `"${taken}" now belongs to another project.`;
        const session = yield* sessions
          .getById({ sessionId: AuthSessionId.make(sessionId) })
          .pipe(orProblem("Could not read who approved."));
        const now = yield* DateTime.now;
        const isOwner =
          Option.isSome(session) &&
          session.value.revokedAt === null &&
          DateTime.isGreaterThan(session.value.expiresAt, now) &&
          session.value.client.deviceType !== "bot" &&
          session.value.scopes.includes(AuthTerminalOperateScope);
        return isOwner
          ? null
          : "The device that approved may not put files into a project. Approve from one with terminal access.";
      },
    ),
  });
});

export const layer = Layer.effect(BotMissionHost, make).pipe(Layer.provide(AuthSessions.layer));
