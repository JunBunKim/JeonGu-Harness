import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import {
  extractSection,
  normalizeText,
  reviewIdentityText,
  sha256Hex,
  validatePremiseCheckBody,
} from "../orchestration-v2/ProposalGate.ts";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T3 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T3 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role"> & { readonly task: string },
): string {
  // Providers run a native slash command only when the prompt starts with one.
  return input.role === undefined ||
    input.role === "general" ||
    SLASH_COMMAND_PATTERN.test(input.task.trimStart())
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}

const PROPOSAL_REVIEW_HEADER_RE = /^[ \t]*PROPOSAL_SHA256:[ \t]*[0-9a-f]{64}[ \t]*$/imu;
const BUILD_REVIEW_HEADER_RE =
  /^[ \t]*(?:PACKET_SHA256|FINISH_LINE_SHA256):[ \t]*[0-9a-f]{64}[ \t]*$/imu;

/** The premise check a request or finish line states, as the three lines that make it that one. */
export const premiseCheckOf = (text: string): string | undefined =>
  validatePremiseCheckBody(text).ok
    ? extractSection(text, "Premise check")
        ?.match(/(?:Assumed|Alternative|Why stay\/pivot):.*/giu)
        ?.join("\n")
    : undefined;

/** Short hash of a valid `## Premise check`, so copying it under another path is no new rethink. */
export const rethinkIdOf = (text: string): string | undefined => {
  const check = premiseCheckOf(text);
  return check === undefined ? undefined : sha256Hex(check).slice(0, 16);
};

/** What a review asks first when its author had to rethink after two that were not accepted. */
export const JUDGE_RETHINK =
  "First judge its `## Premise check`: was the assumption really tested, and does this version follow from it? If not, say so and do not accept.";

/** Ends every review sent as plain text, which is how `reviewRounds` finds it again. */
export const PLAIN_REVIEW_FORMAT = `Decision format: end, after a blank line and outside any code fence, with exactly one of these lines:
VERDICT: ACCEPT
VERDICT: ACCEPT WITH CHANGES
VERDICT: REJECT`;

/** An "or" within the phrase, or a slash or bar that directly joins the two words. */
const choiceOf = (first: string, second: string) =>
  `\\b${first}\\b(?:[^.\\n]{0,60}\\b(?:or|Or|OR)\\b[^.\\n]{0,20}|[\\s*_\`"']{0,6}[/|][\\s*_\`"']{0,6})\\b${second}\\b`;
const VERDICT_CHOICE_RE = new RegExp(
  `${choiceOf("ACCEPT", "REJECT")}|${choiceOf("REJECT", "ACCEPT")}`,
  "u",
);

/** Offers both answers as a choice or on lines of their own. Naming them, as in a test, does not. */
const asksForVerdict = (task: string) =>
  VERDICT_CHOICE_RE.test(task) ||
  (/^\W*(?:VERDICT:)?\W*ACCEPT\b/mu.test(task) && /^\W*(?:VERDICT:)?\W*REJECT\b/mu.test(task));

/**
 * A task that asks for a verdict is a review, whatever role its caller gave it. Work on a gate
 * quotes the same words, so `implementation` is exempt. A hash-bound brief has a gate of its own.
 */
export function asPlainReview(input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "task">) {
  if (input.task === undefined || input.role === "implementation") return undefined;
  const task = normalizeText(input.task);
  if (
    PROPOSAL_REVIEW_HEADER_RE.test(task) ||
    BUILD_REVIEW_HEADER_RE.test(task) ||
    (input.role !== "review" && !asksForVerdict(task))
  )
    return undefined;
  const parts = [task, ...(premiseCheckOf(task) === undefined ? [] : [JUDGE_RETHINK])];
  return { role: "review" as const, task: [...parts, PLAIN_REVIEW_FORMAT].join("\n\n") };
}

/** Blind-tested wording; `ProposalGate` reads the line it asks for. */
const WHERE_IT_WORKS_QUESTION = `Start your final reply with one line that the user will see on the approval card. It says where the change works once it has been approved and carried out. Judge from the exact change, not from what the draft claims. Use exactly one of these forms:
WHERE_IT_WORKS: BUILT IN | <one plain sentence>
WHERE_IT_WORKS: ONLY WHERE SET UP | <one plain sentence>
WHERE_IT_WORKS: NOTHING AUTOMATIC | <one plain sentence>
BUILT IN: it is part of the app, site, service or program being changed. Everyone who uses its next version gets it, with nothing to set up.
ONLY WHERE SET UP: it works by itself afterwards, but only on the computers or accounts where someone installs it or turns it on. Say which.
NOTHING AUTOMATIC: a one-time action, a trial, a decision, or text that a person or an agent has to follow.
If parts of the change differ, answer for the main lasting effect and name the part that differs. If the answer is not BUILT IN and the goal is a lasting one, the sentence also says whether it could have been built in instead.`;

/** `taskPrompt`, plus the approval card's question when the task reviews a proposal. */
export function localTaskPrompt(input: Parameters<typeof taskPrompt>[0]): string {
  const prompt = taskPrompt(input);
  const task = reviewIdentityText(input.task);
  return input.role === "review" &&
    PROPOSAL_REVIEW_HEADER_RE.test(task) &&
    !BUILD_REVIEW_HEADER_RE.test(task)
    ? `${prompt}\n\n${WHERE_IT_WORKS_QUESTION}`
    : prompt;
}
