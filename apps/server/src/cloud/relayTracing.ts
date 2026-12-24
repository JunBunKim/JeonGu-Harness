import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { savedTelemetryTier, type TelemetryTier } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@t3tools/shared/observability";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";

const relayClientTracingConfig = resolveRelayClientTracingConfig();

/**
 * `false` once the environment, the saved telemetry tier or a managed policy opted out. Until
 * the desktop has read the login shell, a shell-profile opt-out is still unknown, so tracing
 * stays off.
 */
export const allowedFor = (
  env: Readonly<Record<string, string | undefined>>,
  policy: ManagedPolicySummary | undefined,
  configuredTier?: TelemetryTier,
) =>
  policy?.limits?.telemetry !== false &&
  env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" &&
  isRelayTracingEnabled(env, { configuredTier });

/** Receives the saved tier, or undefined while nobody chose one. */
type SetSavedTier = (tier: TelemetryTier | undefined) => void;

/**
 * Gives `set` the saved tier now, after each settings change, and when the settings stop or start
 * being readable. Unreadable settings read `off`.
 */
export const followSavedTier = Effect.fn("RelayTracing.followSavedTier")(function* (
  set: SetSavedTier,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  // Subscribed before the first read, so a change between the two is not lost.
  const changes = yield* settings.subscribeChanges;
  const readable = yield* settings.subscribeReadable ?? Effect.succeed(Stream.empty);
  const setFromSettings = settings.getSettings.pipe(
    Effect.map(savedTelemetryTier),
    Effect.orElseSucceed((): TelemetryTier => "off"),
    Effect.map((tier) => set(tier)),
  );
  yield* setFromSettings;
  // An `off` applies even when it is over by now, so nothing recorded before it is sent. Any other
  // level can be out of date on arrival, so it comes from the settings.
  yield* Stream.merge(
    Stream.map(changes, (saved) => savedTelemetryTier(saved) !== "off"),
    readable,
  ).pipe(
    Stream.runForEach((allowed) => {
      if (!allowed) set("off");
      return setFromSettings;
    }),
    Effect.forkScoped,
  );
});

/** For one-shot CLI commands, which run without the settings service. */
const readSavedTier = (set: SetSavedTier) =>
  Effect.map(ServerSettings.readServerSettingsFromDisk, (saved) => set(savedTelemetryTier(saved)));

/** Relay traces leave the machine for T3 Connect, so a policy or the `off` tier stops them. */
export const relayLayer = <E, R>(
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  savedTier: (set: SetSavedTier) => Effect.Effect<void, E, R>,
  tracingConfig = relayClientTracingConfig,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const policy = yield* ManagedPolicy.ManagedPolicy;
      // Desktop shell discovery updates this record in place, so it is reread per span.
      const environment = yield* HostProcess.Environment;
      let configuredTier: TelemetryTier | undefined = "off";
      const consent = RelayTracing.makeConsent(() =>
        allowedFor(environment, undefined, configuredTier),
      );
      yield* savedTier((tier) => {
        configuredTier = tier;
        consent.update();
      });
      return RelayTracing.layer(
        ManagedPolicy.deniedBy(policy, "telemetry") === undefined ? tracingConfig : null,
        // Never the operator's own `service.instance.id`: it names their machine for their receiver.
        { ...resource, serviceInstanceId: processServiceInstanceId() },
        { consent },
      );
    }),
  );

export const layerHeadlessRelayClient = relayLayer(
  {
    serviceName: "t3code-server",
    runtime: "node",
    attributes: nodeProcessRuntimeAttributes(),
    client: "headless-cli",
  },
  readSavedTier,
);

export const layerServerRelayBroker = relayLayer(
  {
    serviceName: "t3code-server",
    runtime: "node",
    attributes: nodeProcessRuntimeAttributes(),
    client: "environment-server",
    component: "relay-broker",
  },
  followSavedTier,
);
