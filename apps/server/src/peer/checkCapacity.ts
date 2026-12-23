import * as NodeModule from "node:module";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HostResources from "../resourceTelemetry/HostResources.ts";

const minimum = 6 * 1024 ** 3;

const windowsCommitAvailable = Effect.try({
  try: () => {
    const require = NodeModule.createRequire(import.meta.url);
    const koffi: typeof import("koffi") = require("koffi");
    // MEMORYSTATUSEX is 64 bytes. ullAvailPageFile is the calling process's commit headroom.
    const status = Buffer.alloc(64);
    status.writeUInt32LE(status.length);
    const read = koffi.load("kernel32.dll").func("int __stdcall GlobalMemoryStatusEx(void *)");
    return read(status) === 1 && status.readBigUInt64LE(32) >= BigInt(minimum);
  },
  catch: () => false,
}).pipe(Effect.orElseSucceed(() => false));

export class CheckCapacity extends Context.Reference<Effect.Effect<boolean>>(
  "t3/peer/CheckCapacity",
  { defaultValue: () => Effect.succeed(false) },
) {}

export const hasCapacity = Effect.flatten(CheckCapacity);

export const layer = Layer.effect(
  CheckCapacity,
  Effect.gen(function* () {
    const host = yield* HostResources.HostResources;
    const platform = yield* HostProcess.Platform;
    return Effect.gen(function* () {
      const [sample, pressure] = yield* Effect.all([host.read, host.readPressure], {
        concurrency: "unbounded",
      });
      const age = DateTime.toEpochMillis(yield* DateTime.now) - sample.sampledAt;
      if (!(
        age >= 0 &&
        age <= 15000 &&
        sample.availableMemoryBytes >= minimum &&
        sample.cpuUtilization !== null &&
        sample.cpuUtilization >= 0 &&
        sample.cpuUtilization < 0.9 &&
        pressure.memory === "none" &&
        pressure.cpu === "none" &&
        pressure.disk === "none" &&
        pressure.io === "none"
      ))
        return false;
      return platform !== "win32" || (yield* windowsCommitAvailable);
    }).pipe(Effect.orElseSucceed(() => false));
  }),
);
