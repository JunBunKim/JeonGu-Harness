import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const answers = (...values: Array<boolean | null>) => {
  let call = 0;
  return () => values[Math.min(call++, values.length - 1)] ?? null;
};

const desktop = (getRelayTelemetryEnabled: () => boolean | null, localEnvironment = true) => ({
  getRelayTelemetryEnabled,
  getLocalEnvironmentEnabled: () => localEnvironment,
});

describe("web runtime relay telemetry policy", () => {
  // `server` is null until this computer's server answers, and always when it has none.
  it.each([
    {
      surface: "desktop opt-out",
      desktopBridge: desktop(() => false),
      server: true,
      exports: false,
    },
    {
      surface: "desktop opt-out with its local environment turned off",
      desktopBridge: desktop(() => false, false),
      server: null,
      exports: false,
    },
    {
      surface: "desktop enabled",
      desktopBridge: desktop(() => true),
      server: true,
      exports: true,
    },
    {
      surface: "desktop enabled with its local environment turned off",
      desktopBridge: desktop(() => true, false),
      server: null,
      exports: true,
    },
    {
      surface: "desktop enabled before its own server has answered",
      desktopBridge: desktop(() => true),
      server: null,
      exports: false,
    },
    {
      surface: "desktop enabled whose own server is at Off",
      desktopBridge: desktop(() => true),
      server: false,
      exports: false,
    },
    {
      surface: "desktop enabled while this device's level is still loading",
      desktopBridge: desktop(() => true),
      server: true,
      tier: null,
      exports: false,
    },
    {
      surface: "desktop enabled with this device at Off",
      desktopBridge: desktop(() => true),
      server: true,
      tier: "off" as const,
      exports: false,
    },
    {
      surface: "desktop opt-out found in the login shell",
      desktopBridge: desktop(answers(null, false, true)),
      server: true,
      exports: false,
    },
    {
      surface: "hosted browser without a primary server",
      desktopBridge: undefined,
      location: new URL("https://app.example.test/"),
      server: null,
      exports: true,
    },
    {
      surface: "browser before its server has answered",
      desktopBridge: undefined,
      server: null,
      exports: false,
    },
    {
      surface: "browser whose server opted out",
      desktopBridge: undefined,
      server: false,
      exports: false,
    },
  ])("applies $surface before the first relay span", async (surface) => {
    const { desktopBridge, server, exports } = surface;
    vi.resetModules();
    vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "false");
    vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "true");
    vi.stubEnv("OTEL_SDK_DISABLED", "true");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.example.test");
    vi.stubGlobal("window", {
      desktopBridge,
      location: "location" in surface ? surface.location : undefined,
    });
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    // Re-import after setting runtime policy: static initialization creates the exporter layer.
    const { runtime: freshRuntime } = await import("./runtime");
    const { setDelegate } = await import("../observability/clientTracer");
    const publicConfig = await import("../cloud/publicConfig");
    publicConfig.setServerRelayTelemetry(server);
    // Relay traces also need this device's own telemetry level.
    publicConfig.setClientTelemetryTier("tier" in surface ? surface.tier : "minimal");
    const userSpans: Array<string> = [];

    try {
      expect(
        await freshRuntime.runPromise(
          Effect.succeed("relay operation completed").pipe(
            Effect.withSpan("relay.first-operation"),
            withRelayClientTracing,
          ),
        ),
      ).toBe("relay operation completed");

      setDelegate(
        Tracer.make({
          span(options) {
            userSpans.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        }),
      );
      await freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan("user.work")));
      expect(userSpans).toEqual(["user.work"]);
    } finally {
      setDelegate(null);
      // Closing the runtime flushes the exporter without waiting for its batch timer.
      await freshRuntime.dispose();
    }

    if (exports) {
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://telemetry.example.test/v1/traces");
      const payload = new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array);
      expect(payload).toContain('"name":"relay.first-operation"');
    } else {
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it.each([
    { surface: "browser", desktopBridge: undefined },
    { surface: "desktop", desktopBridge: desktop(() => true) },
  ])(
    "sends $surface relay spans only while its own server allows them",
    async ({ desktopBridge }) => {
      vi.resetModules();
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
      vi.stubGlobal("window", { desktopBridge, location: undefined });
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
      vi.stubGlobal("fetch", fetchFn);
      const { runtime: freshRuntime } = await import("./runtime");
      const publicConfig = await import("../cloud/publicConfig");
      const relaySpan = (name: string) =>
        freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan(name), withRelayClientTracing));
      publicConfig.setClientTelemetryTier("minimal");

      try {
        publicConfig.setServerRelayTelemetry(null);
        await relaySpan("relay.first-answer-pending");
        publicConfig.setServerRelayTelemetry(true);
        await relaySpan("relay.queued-before-off");
        publicConfig.setServerRelayTelemetry(false);
        await relaySpan("relay.at-off");
        publicConfig.setServerRelayTelemetry(null);
        await relaySpan("relay.restarting-after-off");
        publicConfig.setServerRelayTelemetry(true);
        // The server may come back at Off, so its last Yes does not carry over.
        publicConfig.setServerRelayTelemetry(null);
        await relaySpan("relay.restarting-after-yes");
        publicConfig.setServerRelayTelemetry(true);
        await relaySpan("relay.allowed-again");
      } finally {
        await freshRuntime.dispose();
      }

      // The last span must leave: an exporter dropped at startup or by an Off would send nothing.
      const exported = fetchFn.mock.calls.flatMap(([, init]) =>
        Array.from(
          new TextDecoder().decode(init?.body as Uint8Array).matchAll(/"name":"(relay\.[a-z-]+)"/g),
          ([, name]) => name,
        ),
      );
      expect(exported).toEqual(["relay.allowed-again"]);
    },
  );
});
