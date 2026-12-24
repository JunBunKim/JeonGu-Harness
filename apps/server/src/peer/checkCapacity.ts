import * as NodeModule from "node:module";
import type { RepositoryCheck } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { configureMemory } from "../../../../scripts/lib/workload-memory.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { cleanRevision, invalidCheck } from "./automaticDelegation.ts";

const minimum = 6 * 1024 ** 3;

const windowsCommitAvailableBytes = Effect.try({
  try: () => {
    const require = NodeModule.createRequire(import.meta.url);
    const koffi: typeof import("koffi") = require("koffi");
    // MEMORYSTATUSEX is 64 bytes. ullAvailPageFile is the calling process's commit headroom.
    const status = Buffer.alloc(64);
    status.writeUInt32LE(status.length);
    const read = koffi.load("kernel32.dll").func("int __stdcall GlobalMemoryStatusEx(void *)");
    return read(status) === 1 ? Number(status.readBigUInt64LE(32)) : null;
  },
  catch: () => null,
}).pipe(Effect.orElseSucceed(() => null));

const windowsCommitAvailable = Effect.map(
  windowsCommitAvailableBytes,
  (bytes) => bytes !== null && bytes >= minimum,
);

function parseVirtualStoreDir(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "virtualStoreDir" in parsed &&
      typeof parsed.virtualStoreDir === "string"
    ) {
      return parsed.virtualStoreDir;
    }
  } catch {
    const match = /^\s*["']?virtualStoreDir["']?\s*:\s*["']?(.+?)["']?\s*,?\s*$/m.exec(raw);
    if (match?.[1]) return match[1];
  }
  return null;
}

export class CheckCapacity extends Context.Reference<Effect.Effect<boolean>>(
  "t3/peer/CheckCapacity",
  { defaultValue: () => Effect.succeed(false) },
) {}

type Check = typeof RepositoryCheck.Type;

export interface TestReadiness {
  readonly commit: string;
  readonly receipt: { readonly checkout: string };
  readonly sampledAt: number;
  readonly budget: { readonly checkout: string; readonly file: string; readonly workers: number };
}

export type TestInspector = (
  root: string,
  check: Extract<Check, { kind: "test" }>,
) => Effect.Effect<TestReadiness | null>;

export class InspectTest extends Context.Reference<TestInspector | undefined>(
  "t3/peer/InspectTest",
  { defaultValue: () => undefined },
) {}

export const verifyCheckout = Effect.fn("CheckCapacity.verifyCheckout")(
  function* (
    git: GitVcsDriver.GitVcsDriver["Service"],
    inspect: TestInspector | undefined,
    root: string,
    check: Check,
  ) {
    const file = check.kind === "test" ? check.file : undefined;
    if ((yield* cleanRevision(git, root, file)) !== check.commit)
      return yield* invalidCheck(
        "A repository check requires a clean checkout of the requested commit.",
      );
    if (check.kind !== "test") return;
    const started = DateTime.toEpochMillis(yield* DateTime.now);
    const evidence = inspect
      ? yield* inspect(root, check).pipe(Effect.orElseSucceed(() => null))
      : null;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      evidence?.commit !== check.commit ||
      !(started <= evidence.sampledAt && evidence.sampledAt <= now && now - started < 3000) ||
      evidence.receipt.checkout !== root ||
      evidence.budget.checkout !== root ||
      evidence.budget.file !== check.file ||
      evidence.budget.workers !== 1
    )
      return yield* invalidCheck(
        "This test needs verified dependencies and a matching one-worker budget.",
      );
  },
  Effect.timeoutOrElse({
    duration: "3 seconds",
    orElse: () => Effect.fail(invalidCheck("Repository check readiness timed out.")),
  }),
);

export const canRunCheck = Effect.fn("CheckCapacity.canRunCheck")(
  function* (root: string, check: Check) {
    yield* verifyCheckout(yield* GitVcsDriver.GitVcsDriver, yield* InspectTest, root, check);
    return yield* Effect.flatten(CheckCapacity);
  },
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => false),
);

const checkCapacityLayer = Layer.effect(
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

export const inspectTestLayer = Layer.effect(
  InspectTest,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* HostResources.HostResources;
    const platform = yield* HostProcess.Platform;
    const normalize = (value: string) =>
      platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

    const inspect: TestInspector = Effect.fn("CheckCapacity.inspectLocalTest")(
      function* (root, check) {
        const realRoot = yield* fs.realPath(root);
        if (normalize(realRoot) !== normalize(root)) return null;
        const modulesDir = path.join(realRoot, "node_modules");
        const modulesStat = yield* fs.lstat(modulesDir);
        if (modulesStat.type !== "Directory") return null;
        const vpBin = path.join(modulesDir, "vite-plus", "bin", "vp");
        const vpStat = yield* fs.lstat(vpBin);
        if (vpStat.type !== "File") return null;
        const vpReal = yield* fs.realPath(vpBin);
        const vpRel = path.relative(realRoot, vpReal);
        if (vpRel.startsWith("..") || path.isAbsolute(vpRel)) return null;
        const lockStat = yield* fs.lstat(path.join(modulesDir, ".pnpm", "lock.yaml"));
        if (lockStat.type !== "File") return null;
        const modulesYamlPath = path.join(modulesDir, ".modules.yaml");
        const yamlStat = yield* fs.lstat(modulesYamlPath);
        if (yamlStat.type !== "File" || Number(yamlStat.size) > 16 * 1024 * 1024) return null;
        const virtualStoreDir = parseVirtualStoreDir(yield* fs.readFileString(modulesYamlPath));
        if (
          !virtualStoreDir ||
          normalize(virtualStoreDir) !== normalize(path.join(modulesDir, ".pnpm"))
        )
          return null;
        let workers = 1;
        if (platform === "win32") {
          const [sample, commitBytes] = yield* Effect.all(
            [host.read, windowsCommitAvailableBytes],
            {
              concurrency: "unbounded",
            },
          );
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const age = nowMs - sample.sampledAt;
          if (commitBytes === null || !(age >= 0 && age <= 15000)) return null;
          const measured = yield* Effect.sync(() => {
            try {
              return configureMemory(realRoot, () => ({
                physical: sample.availableMemoryBytes / 1024 ** 2,
                commit: commitBytes / 1024 ** 2,
                elapsed: 0,
              })).measuredTest(check.file);
            } catch {
              return null;
            }
          });
          if (!measured) return null;
          workers = measured.workers;
        }
        const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
        return {
          commit: check.commit,
          receipt: { checkout: root },
          sampledAt,
          budget: { checkout: root, file: check.file, workers },
        };
      },
      Effect.orElseSucceed(() => null),
    );

    return inspect;
  }),
);

export const layer = Layer.merge(checkCapacityLayer, inspectTestLayer);
