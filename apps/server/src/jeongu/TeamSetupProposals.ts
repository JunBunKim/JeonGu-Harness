import { CommandId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamSetupProposal,
  WorkflowAnswerTeamSetupProposalInput,
} from "@t3tools/contracts/workflow";
import { type BotTeamSettings, validateBotTeamSettings } from "@t3tools/shared/botTeamSettings";
import { hasSecrets, redactSecrets, scrubSecrets } from "@t3tools/shared/sensitiveContent";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as BotTeamAcceptance from "./BotTeamAcceptance.ts";
import { computeRolePolicyEnforcementTier, WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

export class TeamSetupProposals extends Context.Service<
  TeamSetupProposals,
  {
    /** Shows a checked team as a card in the setup chat's running turn. Saves nothing. */
    readonly propose: (
      threadId: ThreadId,
      input: { readonly summary: string; readonly settings: unknown },
    ) => Effect.Effect<{ readonly proposalId: string }, RoomDomainError>;
    /** Only `HumanWorkflowApprovals` calls this, for a person's session. */
    readonly answerAsPerson: (
      input: WorkflowAnswerTeamSetupProposalInput,
    ) => Effect.Effect<Pick<TeamSetupProposal, "status">, RoomDomainError>;
  }
>()("t3/jeongu/TeamSetupProposals") {}

const ITEM_PREFIX = "team-setup-proposal:";
const MAX_SUMMARY_CHARS = 2_000;
const EFFORT_OPTIONS = new Set(["effort", "reasoningEffort", "thought_level"]);
const DIRECT_DRAFT_WARNING =
  "This check runs in your project folder and only gets told where the draft is. A checker that ignores the draft tests your untouched project instead, so a bad draft can pass.";

const fail = (problem: string) => Effect.fail(new RoomDomainError({ problem }));
const failed = (problem: string) =>
  Effect.mapError((cause: unknown) => new RoomDomainError({ problem, cause }));

const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const botTeams = yield* BotTeamAcceptance.BotTeamAcceptance;
  const teamSetup = yield* WorkflowTeamSetup.WorkflowTeamSetup;
  const rolePolicies = yield* WorkflowRolePolicyStore;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  // One at a time, so no new proposal replaces a card while it is being accepted.
  const changing = yield* Semaphore.make(1);

  /** The project this chat is about, still in the folder the chat started with. */
  const consultedProject = Effect.fn("TeamSetupProposals.consultedProject")(function* (
    threadId: ThreadId,
  ) {
    const consultation = yield* rolePolicies
      .getConsultation(threadId)
      .pipe(failed("Could not read this chat's project."));
    if (!consultation) return yield* fail("Only a setup chat can propose a bot team.");
    const { projectId, canonicalRoot } = consultation;
    const { root } = yield* teamSetup.withWorkspace(projectId, Effect.succeed);
    if (root !== canonicalRoot)
      return yield* fail("The project moved to another folder. Start a new setup chat.");
    return projectId;
  });

  const enforcementBadges = Effect.fnUntraced(function* (settings: BotTeamSettings) {
    const known = yield* providers.getProviders;
    const badge = (
      botId: string,
      name: string,
      instanceId: string,
      rolePolicy: Parameters<typeof computeRolePolicyEnforcementTier>[0]["rolePolicy"],
    ) => {
      const driver = known.find((p) => p.instanceId === instanceId)?.driver ?? instanceId;
      const { tier, label, detail } = computeRolePolicyEnforcementTier({ driver, rolePolicy });
      return { botId, name, tier, label, detail };
    };
    const readOnly = { readOnly: true };
    const router = settings.coordinator.preset === "fast-gemini" ? "antigravity" : "claudeAgent";
    const { enabled, model } = settings.reviewer;
    return [
      badge("coordinator", "Coordinator", router, readOnly),
      ...settings.makers.map((maker) =>
        badge(maker.id, maker.name, maker.model?.instanceId ?? "claudeAgent", {
          writeRoots: maker.writeRoots,
          disallowedTools: ["Bash", "PowerShell"],
        }),
      ),
      ...(enabled ? [badge("reviewer", "Reviewer", model?.instanceId ?? "codex", readOnly)] : []),
    ];
  });

  const propose = Effect.fn("TeamSetupProposals.propose")(function* (
    threadId: ThreadId,
    input: { readonly summary: string; readonly settings: unknown },
  ) {
    const projectId = yield* consultedProject(threadId);
    // First, so no later message can repeat a secret from the settings.
    if (hasSecrets(input))
      return yield* fail(
        "The proposal holds something that looks like a password, token or key. Take it out and propose again.",
      );
    const summary = input.summary.trim();
    if (!summary || summary.length > MAX_SUMMARY_CHARS)
      return yield* fail(`Give a summary of 1 to ${MAX_SUMMARY_CHARS} characters.`);
    const parsed = validateBotTeamSettings(input.settings);
    if (!parsed.ok) return yield* fail(parsed.problem);
    const proposedSettings = parsed.value;
    for (const { model } of [...proposedSettings.makers, proposedSettings.reviewer])
      if (model && !model.options?.some(({ id }) => EFFORT_OPTIONS.has(id)))
        return yield* fail(
          `Name the effort for "${model.model}" in its options, or leave the model out to use the default.`,
        );
    const checked = yield* botTeams.inspect({ projectId, settings: proposedSettings });
    if (checked.problems.length > 0) return yield* fail(checked.problems.join(" "));

    const activeRunId = (yield* threads
      .getThreadShell(threadId)
      .pipe(failed("Could not read this chat.")))?.activeRunId;
    const { runs } = activeRunId
      ? yield* threads
          .getThreadRecords(threadId, ["runs"], { runIds: [activeRunId] })
          .pipe(failed("Could not read this chat."))
      : { runs: [] };
    const run = runs.find(({ id }) => id === activeRunId);
    if (!run?.rootNodeId)
      return yield* fail("A proposal needs a running turn to show its card in.");
    const proposalId = yield* random.uuidV7().pipe(failed("Could not create the proposal."));
    yield* threads
      .dispatch({
        type: "team_setup_proposal.record",
        commandId: CommandId.make(`${ITEM_PREFIX}${proposalId}:pending`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        turnItemId: TurnItemId.make(`${ITEM_PREFIX}${proposalId}`),
        proposal: {
          proposalId,
          originatingThreadId: threadId,
          projectId,
          summary,
          // Nobody checked the live file for secrets, and a card is stored and sent to every client.
          beforeSettings: scrubSecrets(checked.liveSettings ?? null),
          proposedSettings,
          enforcementBadges: yield* enforcementBadges(proposedSettings),
          directDraftWarning:
            proposedSettings.check.mode === "direct_draft" ? DIRECT_DRAFT_WARNING : null,
          checkFiles: checked.checkFiles,
          expectedRevision: checked.verification.revision,
          status: "pending",
        },
      })
      .pipe(failed("Could not show the proposal."));
    return { proposalId };
  }, changing.withPermit);

  const answerAsPerson = Effect.fn("TeamSetupProposals.answerAsPerson")(
    function* ({
      originatingThreadId: threadId,
      projectId,
      proposalId,
      action,
      expectedRevision,
    }: WorkflowAnswerTeamSetupProposalInput) {
      const { runs, turnItems } = yield* threads
        .getThreadRecords(threadId, ["runs", "turnItems"], {
          turnItemTypes: ["system_notice"],
          messageRoles: [],
        })
        .pipe(failed("Could not read the proposal."));
      const item = turnItems.find(({ id }) => id === `${ITEM_PREFIX}${proposalId}`);
      const proposal = item?.type === "system_notice" ? item.teamSetupProposal : undefined;
      // A fork lists the cards it inherited; only the chat that asked can answer one.
      if (
        !item?.runId ||
        !item.nodeId ||
        item.threadId !== threadId ||
        proposal?.originatingThreadId !== threadId ||
        proposal.projectId !== projectId
      )
        return yield* fail("This proposal can only be answered in the chat that made it.");
      const shownBy = runs.find(({ id }) => id === item.runId);
      if (!shownBy || shownBy.status === "rolled_back")
        return yield* fail("This proposal was removed when the chat was rewound.");
      if (proposal.status !== "pending")
        return yield* fail(`This proposal was already ${proposal.status}.`);
      if (proposal.expectedRevision !== expectedRevision)
        return yield* fail("This is not the proposal you reviewed. Review it again.");
      if (action === "accept") {
        yield* consultedProject(threadId);
        const verification = yield* botTeams.accept({
          projectId,
          settings: proposal.proposedSettings,
          expectedRevision,
          reviewedCheckFiles: proposal.checkFiles,
        });
        // The files can change while they are saved. The team is then not the one that was reviewed.
        if (verification.status !== "accepted") {
          const reasons = verification.status === "changed" ? verification.reasons : [];
          return yield* fail(
            redactSecrets(["The team was saved but is not accepted.", ...reasons].join(" ")),
          );
        }
      }
      const status = action === "accept" ? ("accepted" as const) : ("declined" as const);
      yield* threads
        .dispatch({
          type: "team_setup_proposal.record",
          commandId: CommandId.make(`${ITEM_PREFIX}${proposalId}:${status}`),
          threadId,
          runId: item.runId,
          nodeId: item.nodeId,
          turnItemId: item.id,
          proposal: { ...proposal, status },
        })
        .pipe(
          failed(
            action === "accept"
              ? "The team was accepted, but its card could not be updated."
              : "Could not record your answer.",
          ),
        );
      return { status };
      // Accepting saves files and then the card, and a lost connection must not stop between them.
    },
    Effect.uninterruptible,
    changing.withPermit,
  );

  return TeamSetupProposals.of({ propose, answerAsPerson });
});

export const layer = Layer.effect(TeamSetupProposals, make);
