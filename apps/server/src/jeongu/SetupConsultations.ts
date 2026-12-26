import { CommandId, MessageId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type {
  SetupConsultationSummary,
  WorkflowStartSetupConsultationInput,
} from "@t3tools/contracts/workflow";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  computeRolePolicyEnforcementTier,
  SETUP_CONSULTATION_POLICY,
  WorkflowRolePolicyStore,
} from "./workflowRolePolicy.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

/** Read-only chats that design a project's bot team. They work while Bots are off. */
export class SetupConsultations extends Context.Service<
  SetupConsultations,
  {
    /** Only a person's session may pass `allowAdvisoryReadOnly`; `HumanWorkflowApprovals` checks. */
    readonly start: (
      input: WorkflowStartSetupConsultationInput,
    ) => Effect.Effect<{ readonly threadId: ThreadId }, RoomDomainError>;
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<SetupConsultationSummary>, RoomDomainError>;
    /** Lets one chat go on with a provider that can't fully enforce read-only. */
    readonly allowAdvisory: (threadId: ThreadId) => Effect.Effect<void, RoomDomainError>;
  }
>()("t3/jeongu/SetupConsultations") {}

const failed = (problem: string) => (cause: unknown) => new RoomDomainError({ problem, cause });

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const teamSetup = yield* WorkflowTeamSetup.WorkflowTeamSetup;
  const rolePolicies = yield* WorkflowRolePolicyStore;
  const random = yield* SecureRandom.SecureRandom;

  /** The project's own default when it is a ready Claude account, else the first ready one. */
  const defaultSelection = Effect.fn("SetupConsultations.defaultSelection")(function* (
    projectId: ProjectId,
  ) {
    const current = yield* serverSettings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings.")),
    );
    const { settings } = resolveProjectSettings(current, projectId);
    const ready = (yield* providers.getProviders).filter(
      (provider) =>
        provider.driver === "claudeAgent" &&
        provider.enabled &&
        provider.installed &&
        provider.auth.status !== "unauthenticated" &&
        isProviderAvailable(provider) &&
        resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId),
    );
    const saved = [settings.defaultModelSelection, settings.fallbackModelSelection].find(
      (selection) => ready.some(({ instanceId }) => instanceId === selection?.instanceId),
    );
    const [first] = ready;
    const model = first && DEFAULT_MODEL_BY_PROVIDER[first.driver];
    if (saved) return saved;
    if (first && model) return { instanceId: first.instanceId, model } satisfies ModelSelection;
    return yield* new RoomDomainError({
      problem:
        "No Claude account is ready here. Sign in to Claude, or pick another provider and confirm its weaker read-only protection.",
    });
  });

  return SetupConsultations.of({
    start: Effect.fn("SetupConsultations.start")(function* (input) {
      const { projectId } = input;
      const allowAdvisoryReadOnly = input.allowAdvisoryReadOnly === true;
      const { root } = yield* teamSetup.withWorkspace(projectId, Effect.succeed);
      const modelSelection = input.modelSelection ?? (yield* defaultSelection(projectId));
      const provider = (yield* providers.getProviders).find(
        ({ instanceId }) => instanceId === modelSelection.instanceId,
      );
      const { tier, detail } = computeRolePolicyEnforcementTier({
        driver: provider?.driver,
        rolePolicy: SETUP_CONSULTATION_POLICY,
      });
      if (tier !== "host_enforced" && !allowAdvisoryReadOnly)
        return yield* new RoomDomainError({
          problem: `${detail} Use Claude, or confirm this weaker protection first.`,
        });
      const id = yield* random.uuidV7().pipe(Effect.mapError(failed("Could not start the chat.")));
      const threadId = ThreadId.make(id);
      // Before the thread exists, so not even its first turn can run without the policy.
      yield* rolePolicies
        .bindConsultation(threadId, { projectId, canonicalRoot: root, allowAdvisoryReadOnly })
        .pipe(Effect.mapError(failed("Could not save the chat's read-only policy.")));
      const text = input.prompt?.trim();
      yield* launches
        .launch({
          commandId: CommandId.make(`setup-consultation:${id}`),
          threadId,
          projectId,
          title: "Bot team setup",
          titleRenamed: true,
          modelSelection,
          // A provider with weaker protection then at least asks before it acts.
          runtimeMode: "approval-required",
          interactionMode: "plan",
          workspaceStrategy: { type: "root" },
          ...(text
            ? { initialMessage: { messageId: MessageId.make(id), text, attachments: [] } }
            : {}),
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.mapError(failed("Could not start the setup chat.")));
      return { threadId };
    }),
    list: Effect.fn("SetupConsultations.list")(function* (projectId) {
      return yield* rolePolicies
        .listConsultations(projectId)
        .pipe(Effect.mapError(failed("Could not read this project's setup chats.")));
    }),
    allowAdvisory: Effect.fn("SetupConsultations.allowAdvisory")(function* (threadId) {
      const found = yield* rolePolicies
        .allowAdvisory(threadId)
        .pipe(Effect.mapError(failed("Could not save your choice.")));
      if (!found) return yield* new RoomDomainError({ problem: "This is not a setup chat." });
    }),
  });
});

export const layer = Layer.effect(SetupConsultations, make);
