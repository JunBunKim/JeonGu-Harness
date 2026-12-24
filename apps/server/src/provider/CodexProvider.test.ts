import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  codexSupportedRuntimeModes,
  makeCodexSkillsProbe,
  mapCodexModelCapabilities,
  parseCodexSkillsListResponse,
} from "./CodexProvider.ts";

const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

const codexPluginSummary = (input: {
  readonly id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly enabled: boolean;
}) => ({
  ...input,
  authPolicy: "ON_USE" as const,
  installPolicy: "AVAILABLE" as const,
  source: { type: "local" as const, path: `/plugins/${input.name}` },
});

function makeFakeCodexAppServers(
  options: { readonly pluginList?: "answer" | "fail"; readonly sound?: boolean } = {},
) {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    readonly pluginRequests: Array<unknown>;
    closed: boolean;
  }> = [];
  // `busy` stands in for `pgrep -g`: whether Codex's process group still runs its startup work.
  const startupWork = {
    busy: false,
    loadSound: Deferred.makeUnsafe<Effect.Effect<void>>(),
    polled: Deferred.makeUnsafe<void>(),
    holdAccount: false,
    accountRequested: Deferred.makeUnsafe<void>(),
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand" && command.command === "pgrep") {
        yield* Deferred.succeed(startupWork.polled, undefined);
        const code = ChildProcessSpawner.ExitCode(startupWork.busy ? 0 : 1);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(code),
          exitStatus: Effect.succeed({ _tag: "Exited", code } as const),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: startupWork.busy ? Stream.make(new TextEncoder().encode("1\n")) : Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        pluginRequests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      let soundReady = false;
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      const respondError = (id: unknown, message: string) =>
        Queue.offer(
          output,
          new TextEncoder().encode(`${JSON.stringify({ id, error: { code: -32601, message } })}\n`),
        );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              if (frame.method === "account/read") {
                return startupWork.holdAccount
                  ? Deferred.succeed(startupWork.accountRequested, undefined)
                  : respond(frame.id, { account: null, requiresOpenaiAuth: true });
              }
              if (frame.method === "plugin/list") {
                helper.pluginRequests.push(frame.params);
                if (options.pluginList === "fail") {
                  return respondError(frame.id, "Method not found");
                }
                const cwd = frame.params?.cwds?.[0];
                return respond(frame.id, {
                  marketplaces: [
                    {
                      name: "local",
                      plugins: [
                        codexPluginSummary({
                          id: "hooks-only@local",
                          name: "hooks-only",
                          installed: true,
                          enabled: true,
                        }),
                        ...(cwd
                          ? [
                              codexPluginSummary({
                                id: `repo-tool@${cwd}`,
                                name: "repo-tool",
                                installed: true,
                                enabled: false,
                              }),
                            ]
                          : []),
                      ],
                    },
                  ],
                });
              }
              if (frame.method === "plugin/installed") {
                const plugin = {
                  id: "audiogen@openai-curated-remote",
                  name: "audiogen",
                  source: { type: "remote" },
                  installed: true,
                  enabled: true,
                  authPolicy: "ON_USE",
                  installPolicy: "AVAILABLE",
                };
                return respond(frame.id, {
                  marketplaces: options.sound
                    ? [{ name: "openai-curated-remote", plugins: [plugin] }]
                    : [],
                  marketplaceLoadErrors: [],
                }).pipe(
                  Effect.andThen(
                    Deferred.succeed(
                      startupWork.loadSound,
                      Effect.gen(function* () {
                        soundReady = true;
                        yield* Queue.offer(
                          output,
                          new TextEncoder().encode('{"method":"skills/changed","params":{}}\n'),
                        );
                      }),
                    ),
                  ),
                );
              }
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    ...(soundReady
                      ? [
                          {
                            name: "audiogen:generate-audio",
                            pluginId: "audiogen@openai-curated-remote",
                            path: "/plugins/audiogen/skills/generate-audio/SKILL.md",
                            enabled: true,
                            description: "Generate audio clips",
                            scope: "user",
                          },
                        ]
                      : []),
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner, startupWork };
}

it.effect(
  "the first Codex workspace scan includes Sound when remote skills load after startup",
  () =>
    Effect.gen(function* () {
      const { spawner, startupWork } = makeFakeCodexAppServers({ sound: true });
      const probe = yield* makeCodexSkillsProbe().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const scan = yield* probe({ binaryPath: "codex", cwd: "/project", environment: {} }).pipe(
        Effect.forkChild,
      );
      const loadSound = yield* Deferred.await(startupWork.loadSound);
      yield* TestClock.adjust(0);
      yield* loadSound;
      const { skills } = yield* Fiber.join(scan);
      assert.deepStrictEqual(
        skills.map(({ name, displayName }) => displayName ?? name),
        ["Sound", "skill-in-/project"],
      );
      assert.strictEqual(skills[0]?.name, "audiogen:generate-audio");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map(({ skills }) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("closing the provider stops a probed Codex during or after the probe", () =>
  Effect.gen(function* () {
    const { helpers, spawner, startupWork } = makeFakeCodexAppServers();
    const check = (providerScope: Scope.Scope) =>
      checkCodexProviderStatus(defaultCodexSettings, undefined, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Scope.Scope, providerScope),
      );
    startupWork.busy = true;

    // The snapshot does not wait for Codex's startup work, but shutdown does not either.
    const afterProbe = yield* Scope.make();
    assert.strictEqual((yield* check(afterProbe)).status, "error");
    yield* Deferred.await(startupWork.polled);
    assert.strictEqual(helpers[0]!.closed, false);
    yield* Scope.close(afterProbe, Exit.void);
    assert.strictEqual(helpers[0]!.closed, true);

    // Shutdown can also interrupt a probe in flight, after the provider scope started closing.
    startupWork.holdAccount = true;
    const duringProbe = yield* Scope.make();
    yield* Effect.forkIn(check(duringProbe), duringProbe);
    yield* Deferred.await(startupWork.accountRequested);
    yield* Scope.close(duringProbe, Exit.void);
    assert.strictEqual(helpers[1]!.closed, true);
  }).pipe(Effect.provide(NodeServices.layer), Effect.provideService(HostProcess.Platform, "linux")),
);

it("passes Codex's owning pluginId through, named only where its cache folder agrees", () => {
  const cache = "/Users/test/.codex/plugins/cache";
  const skill = { description: "Skill.", enabled: true, scope: "user" as const };
  const skills = parseCodexSkillsListResponse(
    {
      data: [
        {
          cwd: "/repo",
          errors: [],
          skills: [
            {
              ...skill,
              name: "superpowers:brainstorm",
              path: `${cache}/openai-curated/superpowers/1.2.0/skills/brainstorm/SKILL.md`,
              pluginId: "superpowers@openai-curated",
            },
            {
              ...skill,
              name: "superpowers:plan",
              path: `${cache}/team-market/superpowers/0.9.0/skills/plan/SKILL.md`,
              pluginId: "superpowers@team-market",
            },
            // Elsewhere, or disagreeing with the folder, the id alone is reported.
            {
              ...skill,
              name: "linear:triage",
              path: String.raw`C:\plugins\linear\skills\triage\SKILL.md`,
              pluginId: "linear@remote",
            },
            {
              ...skill,
              name: "moved:skill",
              path: `${cache}/market-a/folder/1.0.0/skills/skill/SKILL.md`,
              pluginId: "other@market-b",
            },
            // A namespaced name or a cache path without a pluginId is not attributed here.
            { ...skill, name: "github:gh-fix-ci", path: "/Users/test/.codex/skills/x/SKILL.md" },
            {
              ...skill,
              name: "legacy",
              path: `${cache}/m/legacy/1.0.0/skills/legacy/SKILL.md`,
              pluginId: null,
            },
            { ...skill, name: "blank", path: "/blank/SKILL.md", pluginId: "  " },
          ],
        },
      ],
    },
    "/repo",
  );
  assert.deepStrictEqual(
    skills.map((entry) => entry.plugin),
    [
      { id: "superpowers@openai-curated", name: "superpowers" },
      { id: "superpowers@team-market", name: "superpowers" },
      { id: "linear@remote" },
      { id: "other@market-b" },
      undefined,
      undefined,
      undefined,
    ],
  );
});

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

it.effect("lists each folder's installed Codex plugins from local marketplaces only", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const catalog = yield* probe({ binaryPath: "codex", cwd: "/alpha", environment: {} });

    assert.deepStrictEqual(catalog.plugins, [
      { id: "hooks-only@local", name: "hooks-only", enabled: true },
      { id: "repo-tool@/alpha", name: "repo-tool", enabled: false },
    ]);
    // No remote catalog kinds and no refetch, so the read never asks the plugin service.
    assert.deepStrictEqual(helpers[0]!.pluginRequests, [
      { marketplaceKinds: ["local"], forceRefetch: false, cwds: ["/alpha"] },
    ]);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.scoped),
);

it.effect("leaves Codex plugins unreported when Codex cannot list them", () =>
  Effect.gen(function* () {
    const { spawner } = makeFakeCodexAppServers({ pluginList: "fail" });
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const catalog = yield* probe({ binaryPath: "codex", cwd: "/alpha", environment: {} });

    assert.deepStrictEqual(
      catalog.skills.map((skill) => skill.name),
      ["skill-in-/alpha"],
    );
    assert.isFalse("plugins" in catalog);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.scoped),
);

it("offers only the modes whose sandbox Codex's managed requirements allow", () => {
  assert.deepStrictEqual(
    codexSupportedRuntimeModes({
      requirements: { allowedSandboxModes: ["read-only", "workspace-write"] },
    }),
    ["approval-required", "auto-accept-edits", "auto"],
  );
  assert.deepStrictEqual(
    codexSupportedRuntimeModes({ requirements: { allowedSandboxModes: ["workspace-write"] } }),
    ["auto-accept-edits", "auto"],
  );
  assert.strictEqual(codexSupportedRuntimeModes({ requirements: null }), undefined);
  assert.strictEqual(codexSupportedRuntimeModes({ requirements: {} }), undefined);
  assert.strictEqual(codexSupportedRuntimeModes(undefined), undefined);
});
