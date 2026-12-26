// oxlint-disable effecttsgo/node-builtin-import -- temp-dir project fixtures and raw drift edits.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTeamVerification, TeamSetupProposal } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WorkflowDefinitions } from "../workflows/WorkflowRuntime.ts";
import * as BotTeamAcceptance from "./BotTeamAcceptance.ts";
import * as TeamSetupProposals from "./TeamSetupProposals.ts";
import { WorkflowRolePolicyStore } from "./workflowRolePolicy.ts";
import * as WorkflowTeamSetup from "./WorkflowTeamSetup.ts";

const stub = <I, S>(tag: Context.Service<I, S>, impl: Partial<S>) => Layer.succeed(tag, impl as S);
const projectId = ProjectId.make("p:main");
const chat = ThreadId.make("chat");
const fork = ThreadId.make("fork");
const settings = {
  version: 1 as const,
  coordinator: { preset: "fast-gemini" as const },
  makers: [{ id: "writer", name: "Writer", job: "Drafts posts", writeRoots: ["drafts"] }],
  check: { mode: "direct_draft" as const, command: "node", args: ["c.mjs"], files: ["c.mjs"] },
  reviewer: { enabled: true },
};

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-propose-" }));
  const root = NodePath.join(base, "main");
  NodeFS.mkdirSync(root);
  NodeFS.writeFileSync(NodePath.join(root, "c.mjs"), "process.exit(0)\n");
  const cards = new Map<string, TeamSetupProposal>();
  const run = { id: RunId.make("run"), rootNodeId: NodeId.make("root"), status: "running" };
  const notice = { type: "system_notice", threadId: chat, runId: run.id, nodeId: run.rootNodeId };
  const threads = {
    getThreadShell: () => Effect.succeed({ activeRunId: run.id }),
    // A fork lists the cards it inherited under the thread that showed them.
    getThreadRecords: () =>
      Effect.sync(() => ({
        runs: [run],
        turnItems: [...cards].map(([id, card]) => ({ ...notice, id, teamSetupProposal: card })),
      })),
    dispatch: (command: { turnItemId: string; proposal: TeamSetupProposal }) =>
      Effect.sync(() => void cards.set(command.turnItemId, command.proposal)),
  } as unknown as Threads.ThreadManagementService["Service"];
  const project = { id: projectId, workspaceRoot: root } as never;
  const getById = () => Effect.succeedSome(project);
  const getEnvironmentId = Effect.succeed("env" as never);
  const consultation = { projectId, canonicalRoot: root, allowAdvisoryReadOnly: false };
  const saving: { raced?: BotTeamVerification } = {};
  const layerTeams = Layer.effect(
    BotTeamAcceptance.BotTeamAcceptance,
    Effect.map(BotTeamAcceptance.BotTeamAcceptance, (real) => ({
      ...real,
      accept: (input) => (saving.raced ? Effect.succeed(saving.raced) : real.accept(input)),
    })),
  ).pipe(Layer.provide(BotTeamAcceptance.layer));
  const services = yield* Layer.build(
    TeamSetupProposals.layer.pipe(
      Layer.provideMerge(layerTeams),
      Layer.provide(WorkflowTeamSetup.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Threads.ThreadManagementService, threads),
          stub(ProjectService.ProjectService, { getById }),
          stub(ProjectStore.ProjectStoreV2, { list: () => Effect.succeed([project]) }),
          stub(WorkflowDefinitions, {}),
          stub(ServerEnvironment.ServerEnvironmentIdentity, { getEnvironmentId }),
          stub(ProviderRegistry.ProviderRegistry, { getProviders: Effect.succeed([]) }),
          stub(WorkflowRolePolicyStore, {
            getConsultation: (id) =>
              Effect.succeed([chat, fork].includes(id) ? consultation : undefined),
          }),
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest({ botsEnabled: true })),
      Layer.provide(ServerConfig.layerTest(base, NodePath.join(base, "server"))),
    ),
  );
  const proposals = Context.get(services, TeamSetupProposals.TeamSetupProposals);
  const problem = <A>(effect: Effect.Effect<A, { readonly problem: string }>) =>
    Effect.map(Effect.flip(effect), (error) => error.problem);
  const show = Effect.map(proposals.propose(chat, { summary: "One writer", settings }), () => {
    const card = [...cards.values()].at(-1)!;
    return {
      card,
      status: () => cards.get(`team-setup-proposal:${card.proposalId}`)?.status,
      answer: (action: "accept" | "decline", change: object = {}) =>
        proposals.answerAsPerson({
          originatingThreadId: chat,
          projectId,
          proposalId: card.proposalId,
          action,
          expectedRevision: card.expectedRevision,
          ...change,
        }),
    };
  });
  return {
    cards,
    proposals,
    problem,
    run,
    saving,
    show,
    at: (rel: string) => NodePath.join(root, rel),
    teams: Context.get(services, BotTeamAcceptance.BotTeamAcceptance),
    setBots: (botsEnabled: boolean) =>
      Context.get(services, ServerSettings.ServerSettingsService)
        .updateSettings({ botsEnabled })
        .pipe(Effect.orDie),
  };
});

it.effect("shows only a checked team, and never repeats a secret it refuses", () =>
  Effect.gen(function* () {
    const { at, cards, problem, proposals, show, teams } = yield* makeFixture;
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const refused = (change: object, threadId = chat) => {
      const input = { summary: "One writer", settings: { ...settings, ...change } };
      return problem(proposals.propose(threadId, input));
    };
    assert.match(yield* refused({}, ThreadId.make("ordinary")), /Only a setup chat/);
    const { check, makers } = settings;
    const inline = ["--password=a7~ z9", "--password=z9~"];
    for (const leak of [
      ...inline.map((arg) => ({ check: { ...check, args: [arg] } })),
      { check: { ...check, args: ["--token", secret] } },
      { [secret]: true },
    ]) {
      const message = yield* refused(leak);
      assert.match(message, /password, token or key/);
      assert.notInclude(message, secret);
    }
    const model = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
    assert.match(yield* refused({ makers: [{ ...makers[0], model }] }), /effort/);
    assert.match(yield* refused({ check: { ...check, files: ["gone.mjs"] } }), /gone\.mjs/);
    assert.isEmpty([...cards]);

    const { card } = yield* show;
    assert.deepInclude(card, { status: "pending", beforeSettings: null, projectId });
    assert.deepEqual(
      card.enforcementBadges.map(({ botId, tier }) => `${botId}: ${tier}`),
      ["coordinator: detect_and_stop", "writer: host_enforced", "reviewer: advisory"],
    );
    assert.match(card.directDraftWarning ?? "", /untouched project/);
    assert.equal(card.checkFiles[0]?.path, "c.mjs");

    // Settings a person wrote by hand can hold a secret too, and the card repeats them.
    const live = {
      ...settings,
      check: { ...check, args: [...inline, "--token", "my-plain", secret] },
    };
    NodeFS.mkdirSync(at("team"));
    NodeFS.writeFileSync(at("team/settings.json"), JSON.stringify(live));
    const { beforeSettings, expectedRevision } = (yield* show).card;
    const hidden = "--password=[redacted]";
    assert.deepEqual(beforeSettings?.check.args, [
      hidden,
      hidden,
      "--token",
      "[redacted]",
      "[redacted]",
    ]);
    assert.equal(expectedRevision, (yield* teams.verify(projectId)).revision);
    assert.include(NodeFS.readFileSync(at("team/settings.json"), "utf8"), secret);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("accepts exactly what was reviewed, once, in its own chat", () =>
  Effect.gen(function* () {
    const { at, problem, run, saving, setBots, show, teams } = yield* makeFixture;
    const stale = yield* show;
    NodeFS.writeFileSync(at("c.mjs"), "process.exit(1)\n");
    assert.match(yield* problem(stale.answer("accept")), /check files changed/);

    const { answer, card, status } = yield* show;
    const elsewhere = /only be answered in the chat/;
    assert.match(yield* problem(answer("accept", { originatingThreadId: fork })), elsewhere);
    assert.match(yield* problem(answer("accept", { projectId: "p:other" })), elsewhere);
    assert.match(yield* problem(answer("decline", { expectedRevision: "r0" })), /Review it again/);
    yield* setBots(false);
    assert.match(yield* problem(answer("accept")), /Bots are off/);
    yield* setBots(true);
    run.status = "rolled_back";
    for (const action of ["accept", "decline"] as const)
      assert.match(yield* problem(answer(action)), /removed when the chat was rewound/);
    assert.deepEqual([NodeFS.existsSync(at("team")), status()], [false, "pending"]);

    run.status = "completed";
    // Accepting reports what it left behind, and only an accepted team may mark the card so.
    const reasons = ["team/writer/profile.json changed or is missing."];
    saving.raced = { status: "changed", reasons, revision: "r2" };
    assert.match(yield* problem(answer("accept")), /not accepted.*writer\/profile\.json changed/);
    saving.raced = { status: "none", revision: "r2" };
    assert.match(yield* problem(answer("accept")), /not accepted/);
    assert.equal(status(), "pending");
    delete saving.raced;

    assert.deepEqual(yield* answer("accept"), { status: "accepted" });
    const verified = yield* teams.verify(projectId);
    assert.deepEqual(verified.status === "accepted" && verified.settings, card.proposedSettings);
    assert.match(yield* problem(answer("decline")), /already accepted/);

    // The next card starts from the team that is there, and goes stale when that changes.
    const next = yield* show;
    assert.deepEqual(next.card.beforeSettings, card.proposedSettings);
    NodeFS.appendFileSync(at("team/settings.json"), "\n");
    assert.match(yield* problem(next.answer("accept")), /changed since you reviewed it/);

    // Declining needs no Bots and changes nothing in the project.
    yield* setBots(false);
    const before = yield* teams.verify(projectId);
    assert.deepEqual(yield* next.answer("decline"), { status: "declined" });
    assert.deepEqual([next.status(), yield* teams.verify(projectId)], ["declined", before]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
