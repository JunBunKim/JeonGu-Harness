import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { allowedFor, followSavedTier, relayLayer } from "./relayTracing.ts";

const tracesTo = (policy?: ManagedPolicyDocument) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        (set) => Effect.sync(() => set("minimal")),
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ).pipe(Layer.provide(ManagedPolicy.layerTest(policy)), Layer.provide(FetchHttpClient.layer)),
    ),
    Effect.map(Option.isSome),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it.effect("relay tracing stays off while a running server cannot read its settings", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettings.ServerSettingsService;
    const readable = yield* PubSub.unbounded<boolean>();
    const allowed = yield* Queue.unbounded<boolean>();
    let unreadable = false;
    const setReadable = (now: boolean) => {
      unreadable = !now;
      return PubSub.publish(readable, now);
    };
    yield* followSavedTier((tier) => {
      // The environment asks for more throughout, as a login shell can.
      Queue.offerUnsafe(allowed, allowedFor({ T3CODE_TELEMETRY_TIER: "full" }, undefined, tier));
    }).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...service,
        getSettings: Effect.suspend(() =>
          unreadable
            ? Effect.fail(
                new ServerSettingsError({ settingsPath: "settings.json", operation: "read-file" }),
              )
            : service.getSettings,
        ),
        subscribeReadable: PubSub.subscribe(readable).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        ),
      }),
    );
    assert.isTrue(yield* Queue.take(allowed));

    // Each `false` counts at once, and again from the read that follows it.
    yield* setReadable(false);
    assert.deepEqual(yield* Queue.takeN(allowed, 2), [false, false]);
    yield* setReadable(true);
    assert.isTrue(yield* Queue.take(allowed));

    // An Off that is over before its push arrives still ends what was recorded before it.
    yield* service.updateSettings({ telemetryTier: "off" });
    yield* service.updateSettings({ telemetryTier: "full" });
    const pushed = yield* Queue.takeN(allowed, 3);
    assert.deepEqual([pushed[0], pushed[2]], [false, true]);
  }).pipe(Effect.provide(ServerSettings.layerTest({ telemetryTier: "full" }))),
);

it("reports the server's relay tracing policy to clients", () => {
  assert.isTrue(allowedFor({}, undefined));
  assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "false" }, undefined));
  assert.isFalse(allowedFor({ CI: "true" }, undefined));
  assert.isTrue(allowedFor({ CI: "true", T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({}, undefined, "off"));
  // A saved Off stays off when the environment asks for telemetry.
  assert.isFalse(
    allowedFor(
      { T3CODE_TELEMETRY_ENABLED: "true", T3CODE_TELEMETRY_TIER: "full" },
      undefined,
      "off",
    ),
  );
  assert.isFalse(allowedFor({ T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, undefined, "full"));
  assert.isFalse(
    allowedFor(
      { T3CODE_TELEMETRY_ENABLED: "true" },
      { organization: "Example Corp", lockedSettings: [], limits: { telemetry: false } },
    ),
  );
});
