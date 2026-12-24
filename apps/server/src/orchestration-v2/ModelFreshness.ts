import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

/**
 * Agent and automated work may not run a Codex or Claude model marked legacy, or an Opus older than
 * the newest one its provider instance lists. A person's own send from a T3 client may, and that
 * approves nothing beyond the send.
 */
export interface OutdatedModelRefusal {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly supportedModels?: ReadonlyArray<string>;
  readonly reason: "legacy" | "older" | "unresolved" | "catalog-unavailable";
}

export const outdatedModelMessage = (refusal: OutdatedModelRefusal): string => {
  const { model, providerInstanceId, reason } = refusal;
  const supported = refusal.supportedModels?.join(", ");
  const problem = {
    legacy: `${model} is a legacy model on ${providerInstanceId}.`,
    older: `${model} is an older Opus than ${supported}, the newest on ${providerInstanceId}.`,
    unresolved: `${model} names no Opus version that ${providerInstanceId} can confirm.`,
    "catalog-unavailable": `T3 cannot verify ${model} against the model list for ${providerInstanceId}.`,
  }[reason];
  const remedy = supported
    ? `Agent and automated work must use ${supported} or another current model.`
    : "Refresh this provider's model list, update the provider, or choose another provider or model family.";
  return `${problem} ${remedy} A person can still run it by sending the message from T3.`;
};

// "opus" as its own word, so Claude's `opusplan` counts and a model called "octopus" does not.
const OPUS_NAME = /(?<![a-z])opus(?:plan)?(?![a-z])/i;
// The version follows the family (`claude-opus-4-8`) or, in older ids, precedes it
// (`claude-3-opus`). Two digits at most, so a release date is not read as a minor version.
const VERSION_AFTER_NAME = /(?<![a-z])opus[-_. ](\d{1,2})(?!\d)(?:[-_.](\d{1,2})(?!\d))?/i;
const VERSION_BEFORE_NAME = /(?<!\d)(\d{1,2})(?:[-.](\d{1,2}))?-opus(?![a-z])/i;

type OpusVersion = readonly [major: number, minor: number];

const opusVersion = (id: string): OpusVersion | undefined => {
  const match = VERSION_AFTER_NAME.exec(id) ?? VERSION_BEFORE_NAME.exec(id);
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : undefined;
};

const compareVersions = (left: OpusVersion, right: OpusVersion) =>
  left[0] - right[0] || left[1] - right[1];

// Slug first, then alias, as `resolveClaudeCatalogModel` does. A custom model's id takes the
// built-in alias it shadows, as `scopeClaudeModelCatalog` does.
const listedModel = (models: ReadonlyArray<ServerProviderModel>, requested: string) => {
  const lower = requested.toLowerCase();
  return (
    models.find((model) => model.slug === requested) ??
    models.find((model) => model.isCustom && model.slug.toLowerCase() === lower) ??
    models.find((model) => model.aliases?.some((alias) => alias.toLowerCase() === lower))
  );
};

type RefusalGrounds = Pick<OutdatedModelRefusal, "reason" | "supportedModels">;

// The Opus version floor needs no lifecycle mark, so it holds on every driver.
const opusVersionRefusal = (
  models: ReadonlyArray<ServerProviderModel>,
  resolved: string,
): RefusalGrounds | undefined => {
  if (!OPUS_NAME.test(resolved)) return undefined;
  let newest: { readonly slug: string; readonly version: OpusVersion } | undefined;
  for (const model of models) {
    // Custom ids are typed by hand, so they never raise the floor.
    const version = model.isCustom ? undefined : opusVersion(model.slug);
    if (version && (!newest || compareVersions(version, newest.version) > 0)) {
      newest = { slug: model.slug, version };
    }
  }
  if (!newest) return { reason: "catalog-unavailable" };
  const version = opusVersion(resolved);
  if (version && compareVersions(version, newest.version) >= 0) return undefined;
  return { reason: version ? "older" : "unresolved", supportedModels: [newest.slug] };
};

/**
 * Why agent and automated work may not use `selection`, judged by its instance's `models`.
 * `catalogRetires` is given only for the drivers whose legacy marks count.
 */
export const outdatedModelRefusal = (
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel>,
  catalogRetires?: (id: string) => boolean,
): OutdatedModelRefusal | undefined => {
  // A custom row carries no lifecycle mark, but can still name a known legacy model.
  // ChatGPT-connected Codex also leaves its built-in rows unmarked.
  const isLegacy = (row: ServerProviderModel | undefined, id: string) =>
    catalogRetires !== undefined &&
    ((!row?.isCustom && row?.isLegacy === true) || catalogRetires(row?.slug ?? id));
  const requested = selection.model.trim();
  const row = listedModel(models, requested);
  const grounds: RefusalGrounds | undefined = isLegacy(row, requested)
    ? {
        reason: "legacy",
        supportedModels: models
          .filter(
            (model) =>
              !model.isCustom &&
              !isLegacy(model, model.slug) &&
              !opusVersionRefusal(models, model.slug),
          )
          .slice(0, 5)
          .map((model) => model.slug),
      }
    : opusVersionRefusal(models, row?.slug ?? requested);
  return (
    grounds && { providerInstanceId: selection.instanceId, model: selection.model, ...grounds }
  );
};

/** Whether a run's own message holds its start to the policy: all but a person's own send. */
export const isRunHeldToModelFreshness = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "notification" | "delegatedCompletion"
  >,
): boolean =>
  // A buffered wake replays output the provider already produced; it prompts no model.
  !isBufferedProviderNotification(message) &&
  // A scheduled delivery keeps its task's createdBy, even after an agent edits the task.
  (message.createdBy !== "user" || message.scheduledTaskId !== undefined);

/**
 * Whether a command is checked before it commits: an agent's request, which can correct itself and
 * retry, and idle compaction, which is then skipped quietly. Other automation is judged when its
 * turn starts, where a refusal is visible and drops no message.
 */
export const isCommandHeldToModelFreshness = (
  command: OrchestrationV2ServerCommand,
  fromMcpRequest: boolean,
): boolean => {
  if (command.type === "message.dispatch") {
    // The server re-delivering an accepted steer; refusing the command would lose the message.
    if (
      command.steerFollowUpOfRunId !== undefined ||
      command.steerFollowUpAfterRunOrdinal !== undefined
    ) {
      return false;
    }
    if (command.idleCompaction !== undefined) return true;
  }
  return fromMcpRequest || ("creationSource" in command && command.creationSource === "mcp");
};

/**
 * The selections a planned command would send to a provider or pin on a thread. A command that
 * starts nothing and picks no model has none, so Stop and settle stay open on an outdated model.
 */
export const selectionsUsedByCommand = (
  command: OrchestrationV2ServerCommand,
  plan: {
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
  },
): ReadonlyArray<ModelSelection> => {
  const selections: Array<ModelSelection> = [];
  if (
    command.type === "thread.create" ||
    command.type === "thread.model-selection.set" ||
    command.type === "provider.switch"
  ) {
    selections.push(command.modelSelection);
  }
  // A new attempt re-runs its run, possibly on another selection; other run updates start nothing.
  const restarted = new Set(
    plan.events.flatMap((event) =>
      event.type === "run-attempt.created" ? [event.payload.runId] : [],
    ),
  );
  for (const event of plan.events) {
    if (
      event.type === "run.created" ||
      (event.type === "run.updated" &&
        (restarted.has(event.payload.id) || command.type === "queued-run.edit"))
    ) {
      selections.push(event.payload.modelSelection);
    }
  }
  for (const { request } of plan.effects) {
    if (
      (request.type === "provider-turn.steer" ||
        request.type === "provider-session.apply-model-selection") &&
      request.modelSelection !== undefined
    ) {
      selections.push(request.modelSelection);
    }
  }
  return selections;
};
