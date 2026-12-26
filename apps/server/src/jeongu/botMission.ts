// The built-in bot mission: a Coordinator picks a Maker, the project's own check and an independent
// reviewer judge its draft, and only a person puts it in the project.
import type { WorkflowReviewCardData } from "@t3tools/contracts/workflow";
import { DEFAULT_MAKER_MODEL } from "@t3tools/shared/teamBlueprint";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { jsonText } from "../workflows/WorkflowStore.ts";
import { RunContext, step, stop, tags, text, title, workflow } from "../workflows/workflow.ts";
import { agent, ask } from "../workflows/workflowAgent.ts";
import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import {
  checkRound,
  type CheckOutcome,
  type CriticVerdict,
  makerStepName,
  reviewChecks,
  reviewCoverage,
  reviewRound,
  sealRound,
  withEffort,
} from "./botMissionCheck.ts";
import { cleanUpMission, deliverRound, explainDelivery } from "./botMissionDelivery.ts";
import { linkBotThread, makeRoundFolder, readActiveMakers, roundDir } from "./botMissionFiles.ts";
import { BotMissionHost } from "./BotMissionHost.ts";
import { BotMission } from "./botMissionInput.ts";
import { RoomDomainError } from "./workflowRoomLog.ts";
import { archiveRejectedStagingRun } from "./workflowStagingFs.ts";
import {
  bindWarmMakerThread,
  buildCoordinatorLaunch,
  buildWarmMakerStep,
  type WarmMakerThreadHandle,
} from "./workflowTeamHelpers.ts";

const MAX_ROUNDS = 5;
const ANSWER_WITHIN = "7 days";

const MakerReply = Schema.Struct({ summary: Schema.String });
const ThreadHandle = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  environment: Schema.optional(Schema.String),
});
const MissionResult = Schema.Struct({
  summary: Schema.String,
  files: Schema.Array(Schema.String),
});

const activeMakers = (name: string, { projectRoot, settings }: BotMission) =>
  step(
    name,
    { returns: Schema.Array(Schema.String) },
    readActiveMakers(projectRoot, settings.makers),
  );

type Launch = Parameters<WorkflowAgents["Service"]["start"]>[0];
/**
 * Runs an agent step that asks `prepare` at each launch. A step's launch can fail and be tried again
 * days later, when what an earlier step read of the team no longer holds.
 */
const launchedAfter = <A, E, R, X extends { readonly _tag: string }>(
  prepare: (launch: Launch) => Effect.Effect<Launch, X>,
  agentStep: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(WorkflowAgents, (agents) =>
    Effect.provideService(agentStep, WorkflowAgents, {
      ...agents,
      start: (launch) =>
        prepare(launch).pipe(
          Effect.mapError((error) => new WorkflowAgentError({ reason: text(error) })),
          Effect.flatMap(agents.start),
        ),
    }),
  );

/** Which Maker does the work, and what it is told. The Coordinator never sees one that can't. */
const routeMission = Effect.fn("botMission.route")(function* (mission: BotMission) {
  const { projectId, projectRoot, settings, roomContext } = mission;
  let request = mission.prompt;
  const notes = roomContext?.length ? jsonText(roomContext) : "";
  for (let turn = 1; ; turn++) {
    const briefFor = (active: ReadonlyArray<string>) =>
      [
        "Decide who does this request. For `delegate` or `revise`, name one exact `targetBot` and brief it. Use `ask_human` only when the request can't be acted on as written, and `noop` when nothing needs doing.",
        `Makers:\n${settings.makers
          .filter(({ id }) => active.includes(id))
          .map(
            ({ id, name, job, writeRoots }) =>
              `- targetBot "${id}", ${name}: ${job}. Writes ${writeRoots.join(", ")}`,
          )
          .join("\n")}`,
        ...(notes ? [`Room notes:\n${notes.slice(-16_384)}`] : []),
        `Request:\n${request}`,
      ].join("\n\n");
    const active = yield* activeMakers(`team-${turn}`, mission);
    if (active.length === 0)
      return yield* stop("Every maker is paused or retired. Resume one, then start a new mission.");
    const { value: route } = yield* launchedAfter(
      Effect.fnUntraced(function* (launch) {
        // Only a request to correct its answer goes to a thread it already has.
        if (launch.thread !== undefined) return launch;
        const now = yield* readActiveMakers(projectRoot, settings.makers);
        if (now.length === 0)
          return yield* new RoomDomainError({
            problem: "Every maker is paused or retired. Resume one, then resume this mission.",
          });
        return { ...launch, prompt: briefFor(now) };
      }),
      agent(
        `coordinator-${turn}`,
        buildCoordinatorLaunch({
          project: projectId,
          preset: settings.coordinator.preset,
          brief: briefFor(active),
        }).agentOptions,
      ),
    );
    if (route.action === "noop") return { done: route.brief || route.reason };
    if (route.action !== "ask_human") {
      // Read again: the Coordinator takes minutes, and a person may have paused the bot meanwhile.
      const target = settings.makers.find(({ id }) => id === route.targetBot);
      if (target === undefined)
        return yield* stop(
          `The coordinator picked "${route.targetBot ?? ""}", which is not one of its makers.`,
        );
      if (!(yield* activeMakers(`assign-${turn}`, mission)).includes(target.id))
        return yield* stop(`${target.name} was paused or retired before it could start.`);
      return { maker: target, brief: route.brief, request };
    }
    const answer = yield* ask(`clarify-${turn}`, {
      kind: "clarify",
      humanOnly: true,
      timeout: ANSWER_WITHIN,
      title: route.brief || route.reason || "What should the team do?",
      choices: [
        { value: "answer", label: "Answer", requireReason: true },
        { value: "stop", label: "Stop the mission" },
      ],
    });
    if (Option.isNone(answer)) return yield* stop("Nobody answered the coordinator's question.");
    if (answer.value.choice === "stop") return yield* stop("You stopped the mission.");
    request += `\n\nThe owner added:\n${answer.value.reason ?? ""}`;
  }
});

const makerBrief = (runId: string, round: number, writeRoots: ReadonlyArray<string>) => {
  const folder = roundDir(runId, round);
  return [
    `Write your files under ${folder}/, each at the path it should have in the project: ${folder}/${writeRoots[0]}/example.md becomes ${writeRoots[0]}/example.md.`,
    `Only files for ${writeRoots.join(", ")} can be delivered, and everything in that folder is part of your draft${round > 1 ? ", so also write the files you did not change" : ""}.`,
    "Then submit a short summary of what you made. The owner decides whether it goes into the project.",
  ].join("\n");
};

/** Why each choice can't be picked on this card, or nothing when it can. */
const cardChoices = (
  { settings }: BotMission,
  check: CheckOutcome,
  critic: CriticVerdict | null,
  round: number,
) => {
  const noApproval =
    check.outcome !== "passed"
      ? "Only a draft that passed the check can be applied."
      : settings.reviewer.enabled && critic?.verdict !== "pass"
        ? "Only a draft that the independent reviewer passed can be applied."
        : undefined;
  const noRecheck =
    check.outcome === "did_not_finish"
      ? undefined
      : "Recheck is only for a check that didn't finish.";
  const unless = (disabledReason?: string) =>
    disabledReason === undefined ? {} : { disabledReason };
  return [
    { value: "approve", label: "Approve & Apply", approves: true, ...unless(noApproval) },
    { value: "recheck", label: "Recheck", approves: false, ...unless(noRecheck) },
    {
      value: "revise",
      label: "Revise",
      approves: false,
      requireReason: true,
      description:
        round < MAX_ROUNDS
          ? "Send it back with a note."
          : `This was draft ${MAX_ROUNDS} of ${MAX_ROUNDS}. Revising again ends the mission and archives the draft.`,
    },
    { value: "reject", label: "Reject", approves: false },
  ] as const;
};

export const botMission = workflow(
  "jeongu-bot-mission",
  {
    version: 1,
    payload: BotMission,
    returns: MissionResult,
    asks: { review: "Review", clarify: "Clarification" },
    // A step that failed, above all a delivery, goes on when its owner says so.
    resumeAfter: [],
    onEnd: cleanUpMission,
  },
  Effect.fnUntraced(function* (mission: BotMission, run: { readonly id: string }) {
    const { projectRoot, settings } = mission;
    const context = yield* RunContext;
    const host = Option.getOrThrow(yield* Effect.serviceOption(BotMissionHost));
    yield* title(mission.prompt.slice(0, 72));
    yield* tags(["bot:coordinator", "now:coordinator"]);
    const route = yield* routeMission(mission);
    if ("done" in route) return { summary: route.done, files: [] };
    const { maker } = route;
    let { request, brief } = route;
    yield* tags([`bot:${maker.id}`, `now:${maker.id}`]);

    const archiveAndStop = (reason: string) =>
      archiveRejectedStagingRun({ projectRoot }).pipe(
        Effect.orDie,
        Effect.andThen(stop(`${reason} Its draft is in .jeongu/bot-backup.`)),
      );
    let thread: WarmMakerThreadHandle | undefined;
    for (let round = 1; ; round++) {
      yield* step(
        `folder-r${round}`,
        { returns: Schema.Void },
        makeRoundFolder(projectRoot, run.id, round),
      );
      const task = {
        brief: `${brief}\n\n${makerBrief(run.id, round, maker.writeRoots)}`,
        returns: MakerReply,
      };
      const makerStep = makerStepName(round);
      const warm = thread;
      const options = warm
        ? { ...task, thread: { threadId: warm.threadId, environment: warm.environment } }
        : yield* Effect.orDie(
            buildWarmMakerStep({
              ...task,
              project: mission.projectId,
              title: `${maker.name}: ${mission.prompt.slice(0, 60)}`,
              model: withEffort(maker.model ?? DEFAULT_MAKER_MODEL),
              rolePolicy: {
                // A thread's limits never change, so the first round names every later folder too.
                writeRoots: Array.from({ length: MAX_ROUNDS }, (_, n) => roundDir(run.id, n + 1)),
                disallowedTools: ["Bash", "PowerShell"],
                allowWorkflowControl: false,
              },
            }),
          );
      const draft = yield* launchedAfter(
        Effect.fnUntraced(function* (launch) {
          if (!(yield* readActiveMakers(projectRoot, settings.makers)).includes(maker.id))
            return yield* new RoomDomainError({
              problem: `${maker.name} is paused or retired. Bring it back, then resume this mission, or cancel it.`,
            });
          // Its records are asked for here and not before: a replay past this launch has no need of them.
          if (warm)
            yield* buildWarmMakerStep({ ...task, thread: warm }).pipe(
              Effect.provideService(RunContext, context),
            );
          return launch;
        }),
        agent(makerStep, options),
      );
      if (thread === undefined) {
        // Kept as a step's result: nothing before a delivery may ask for these records again.
        const { startedAt, ...bound } = yield* step(
          "bind-thread",
          { returns: Schema.Struct({ ...ThreadHandle.fields, startedAt: Schema.String }) },
          Effect.gen(function* () {
            const bound = yield* bindWarmMakerThread(draft.thread);
            // Written as the thread was launched, not now that its first turn is over.
            const launched = (yield* context.store.steps(run.id)).find(
              ({ name }) => name === makerStep,
            );
            return { ...bound, startedAt: launched!.started_at };
          }).pipe(Effect.provideService(RunContext, context)),
        );
        thread = bound;
        yield* step(
          "link-thread",
          { returns: Schema.Void },
          Effect.gen(function* () {
            const { threadId, environment = mission.environmentId } = bound;
            const updatedAt = DateTime.formatIso(yield* DateTime.now);
            const at = { startedAt, updatedAt };
            const link = { threadId, environmentId: environment, runId: run.id, ...at };
            yield* linkBotThread(projectRoot, maker.id, link);
          }).pipe(
            // Only the shortcut to the thread is lost, never the work.
            Effect.catch((error) => Effect.logWarning("Could not link a bot's thread", error)),
          ),
        );
      }

      const sealed = yield* sealRound(mission, maker, host, run.id, round);
      const judge = Effect.fnUntraced(function* (attempt: number) {
        if ("refused" in sealed) {
          const check: CheckOutcome = { outcome: "refused", detail: sealed.refused };
          return { attempt, check, critic: null };
        }
        const check = yield* checkRound(mission, maker, host, sealed, round, attempt);
        const critic =
          settings.reviewer.enabled && check.outcome === "passed"
            ? yield* reviewRound(mission, host, request, sealed, check, round, attempt)
            : null;
        return { attempt, check, critic };
      });
      let judged = yield* judge(1);
      let notice = "";
      for (let asking = 1; ; asking++) {
        const { attempt, check, critic } = judged;
        const review: WorkflowReviewCardData = {
          version: 1,
          projectRoot,
          summary: `${notice}${draft.value.summary}`,
          producerSteps: [makerStep],
          items: ("refused" in sealed ? [] : reviewCoverage(projectRoot, sealed).items).map(
            (item) => ({ ...item, id: item.targetPath, label: item.targetPath, status: "changed" }),
          ),
          checks: reviewChecks(mission, check, critic, round, attempt),
        };
        const decision = yield* ask(`review-r${round}-${asking}`, {
          kind: "review",
          humanOnly: true,
          approvalScope: "privileged",
          title: `Review ${maker.name}'s draft ${round} of ${MAX_ROUNDS}`,
          timeout: ANSWER_WITHIN,
          data: { review: review as unknown as Schema.Json },
          choices: cardChoices(mission, check, critic, round),
        });
        if (Option.isNone(decision))
          return yield* archiveAndStop("Nobody answered the review in 7 days.");
        const { choice, reason = "", answeredBySession: sessionId = "" } = decision.value;
        if (choice === "reject") return yield* archiveAndStop("You rejected the draft.");
        if (choice === "recheck") {
          judged = yield* judge(attempt + 1);
          notice = "";
          continue;
        }
        if (choice === "revise") {
          if (round === MAX_ROUNDS)
            return yield* archiveAndStop(`The mission ended after ${MAX_ROUNDS} drafts.`);
          if (!(yield* activeMakers(`revise-r${round}-${asking}`, mission)).includes(maker.id)) {
            notice = `${maker.name} is paused or retired, so it can't revise now. `;
            continue;
          }
          request += `\n\nThe owner asked for changes:\n${reason}`;
          brief = `The owner asks for changes to your draft:\n${reason}`;
          break;
        }
        // Asked again rather than ended, so a device that may not approve never costs the draft.
        const problem = yield* step(
          `approver-r${round}-${asking}`,
          { returns: Schema.NullOr(Schema.String) },
          host.deliveryProblem(
            mission,
            sessionId,
            review.items.map(({ targetPath = "" }) => targetPath),
          ),
        );
        if (problem !== null || decision.value.humanSessionVerified !== true) {
          notice = `Not applied. ${problem ?? "Only a person can approve."} `;
          continue;
        }
        if ("refused" in sealed || decision.value.approvedRevisionHash !== sealed.revisionHash)
          return yield* stop(
            explainDelivery({ status: "refused", reason: "draft_changed", files: [] }),
          );
        const result = yield* deliverRound(mission, host, sealed, { sessionId, round, attempt });
        if (result.status !== "applied") return yield* stop(explainDelivery(result));
        return {
          summary: draft.value.summary,
          files: result.files.map(({ targetPath }) => targetPath),
        };
      }
    }
  }),
);
