import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { describe, expect, it, vi } from "vite-plus/test";

import { createHostResourcesReadingAtom, summarizeHostStorage } from "./hostStorage.ts";
import { EnvironmentRpcUnavailableError, scopeRequiredError } from "./rpc/client.ts";

const GiB = 1024 ** 3;

describe("summarizeHostStorage", () => {
  it("does not add a WSL distro disk to the Windows drives that may hold it", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 900 * GiB, totalBytes: 1000 * GiB },
        { mount: "/mnt/c", freeBytes: 200 * GiB, totalBytes: 500 * GiB, isWslDrive: true },
      ],
    });

    expect(storage?.combined).toBeNull();
    expect(storage?.disks).toHaveLength(2);
    expect(storage?.primary).toMatchObject({ freeBytes: 900 * GiB, totalBytes: 1000 * GiB });
  });

  it("still sums disks when none is a WSL drive", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
        { mount: "/work", freeBytes: 30 * GiB, totalBytes: 100 * GiB },
      ],
    });

    expect(storage?.combined).toEqual({
      freeBytes: 50 * GiB,
      usedBytes: 150 * GiB,
      totalBytes: 200 * GiB,
      usedPercent: 75,
    });
    expect(storage?.primary).toEqual(storage?.combined);
  });
});

describe("createHostResourcesReadingAtom", () => {
  type Result = AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>;

  // `sampledAt` is the server's clock, set far from the client's so reading it would show.
  const sample = (cpuUtilization: number): HostResourcesSnapshot => ({
    sampledAt: 1,
    cpuUtilization,
    cpuCount: 8,
    availableMemoryBytes: 8 * GiB,
    totalMemoryBytes: 16 * GiB,
  });
  const TIMEOUT = Cause.fail(new Cause.TimeoutError());
  const LOST_TRANSPORT = Cause.fail(
    new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: null }),
    }),
  );
  const UNAVAILABLE = Cause.fail(
    new EnvironmentRpcUnavailableError({ environmentId: "host", message: "not connected" }),
  );
  const UNAUTHORIZED = Cause.fail(scopeRequiredError("orchestration:read"));

  function mountReading() {
    const timers = vi.useFakeTimers({ now: 1_000_000 });
    const registry = AtomRegistry.make();
    const resultAtom = Atom.make<Result>(AsyncResult.initial());
    const connectedAtom = Atom.make(true);
    const readingAtom = createHostResourcesReadingAtom({ resultAtom, connectedAtom });
    const unmount = registry.mount(readingAtom);
    return {
      read: () => registry.get(readingAtom),
      succeed: (snapshot: HostResourcesSnapshot) =>
        registry.set(resultAtom, AsyncResult.success(snapshot)),
      fail: (cause: Cause.Cause<unknown>) =>
        registry.set(
          resultAtom,
          AsyncResult.failureWithPrevious(cause, {
            previous: Option.some(registry.get(resultAtom)),
          }),
        ),
      setConnected: (connected: boolean) => registry.set(connectedAtom, connected),
      advance: (ms: number) => vi.advanceTimersByTime(ms),
      unmount,
      [Symbol.dispose]: () => {
        registry.dispose();
        timers.useRealTimers();
      },
    };
  }

  it.each([
    ["a timeout", TIMEOUT],
    ["a lost transport", LOST_TRANSPORT],
    ["an unavailable environment", UNAVAILABLE],
  ])("keeps the last reading as stale after %s until it is 60 s old", (_name, cause) => {
    using host = mountReading();
    host.succeed(sample(0.25));
    expect(host.read()).toEqual({ snapshot: sample(0.25), stale: false });

    host.advance(20_000);
    host.fail(cause);
    expect(host.read()).toEqual({ snapshot: sample(0.25), stale: true });
    // Another failed poll must not extend the sample's 60 s.
    host.advance(20_000);
    host.fail(cause);
    host.advance(20_000);
    expect(host.read()).toEqual({ snapshot: sample(0.25), stale: true });
    host.advance(1);
    expect(host.read()).toBeNull();

    host.succeed(sample(0.5));
    expect(host.read()).toEqual({ snapshot: sample(0.5), stale: false });

    // The clock can pass the limit between any two reads of it while the reading is worked out.
    for (const readsBeforeLimit of [0, 1, 2, 3]) {
      host.succeed(sample(0.5));
      host.advance(60_000);
      const atLimit = vi.getMockedSystemTime()!.getTime();
      let reads = 0;
      {
        using _now = vi
          .spyOn(Date, "now")
          .mockImplementation(() => (reads++ < readsBeforeLimit ? atLimit : atLimit + 1));
        host.fail(cause);
      }
      host.advance(1);
      expect(host.read(), `limit passed after ${readsBeforeLimit} clock reads`).toBeNull();
    }
  });

  it("drops the reading on a refusal, and a later timeout does not bring it back", () => {
    using host = mountReading();
    host.succeed(sample(0.25));
    host.fail(Cause.combine(TIMEOUT, UNAUTHORIZED));
    expect(host.read()).toBeNull();
    host.fail(TIMEOUT);
    expect(host.read()).toBeNull();
  });

  it("never shows a reading from before a disconnect again", () => {
    using host = mountReading();
    host.succeed(sample(0.25));
    host.setConnected(false);
    expect(host.read()).toBeNull();
    host.setConnected(true);
    expect(host.read()).toBeNull();
    host.fail(TIMEOUT);
    expect(host.read()).toBeNull();

    // An idle machine can answer with the same numbers; the new answer still counts as live.
    host.advance(1);
    host.succeed(sample(0.25));
    expect(host.read()).toEqual({ snapshot: sample(0.25), stale: false });

    host.fail(TIMEOUT);
    expect(host.read()).toEqual({ snapshot: sample(0.25), stale: true });
    host.setConnected(false);
    host.setConnected(true);
    expect(host.read()).toBeNull();
  });

  it("leaves no expiry timer behind once nothing shows the reading", () => {
    using host = mountReading();
    host.succeed(sample(0.25));
    host.fail(TIMEOUT);
    // Flushes the registry's own zero-delay tasks, leaving only the expiry.
    host.advance(0);
    expect(vi.getTimerCount()).toBe(1);
    host.unmount();
    host.advance(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
