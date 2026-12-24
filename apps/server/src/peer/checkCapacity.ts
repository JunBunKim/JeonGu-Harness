import * as NodeModule from "node:module";
import * as NodeUtil from "node:util";
import type { RepositoryCheck } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { configureMemory, startHeadroomMiB } from "../../../../scripts/lib/workload-memory.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { cleanRevision, invalidCheck } from "./automaticDelegation.ts";

const minimumPhysicalBytes = startHeadroomMiB.physical * 1024 ** 2;
const minimumWindowsCommitBytes = startHeadroomMiB.commit * 1024 ** 2;
const maxMetadataBytes = 16 * 1024 * 1024;
const yamlLine = /^( *)(?:- (.+)|("[^"]*"|'[^']*'|[^\s"'#-].*?):(?: (.+))?)$/u;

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

const sha256Hex = (data: Uint8Array) =>
  Effect.promise(async () =>
    Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(data))).toString("hex"),
  );

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function yamlScalar(text: string): unknown {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (/^(?:\{\}|\[\]|true|false|0|[1-9]\d*|".*")$/u.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

// Strict block-YAML subset pnpm writes; matches scripts/readiness.ts and rejects unknown syntax.
function parseLockYaml(text: string): Record<string, unknown> | null {
  const top: Record<string, unknown> = { document: {} };
  const open: Array<{ indent: number; parent: Record<string, unknown>; slot: string }> = [
    { indent: -1, parent: top, slot: "document" },
  ];
  for (const line of text.split("\n")) {
    if (/^\s*(?:#|$)/u.test(line)) continue;
    const match = yamlLine.exec(line);
    if (!match) return null;
    const [, spaces = "", item, key = "", value] = match;
    while ((open.at(-1)?.indent ?? -1) >= spaces.length) open.pop();
    const frame = open.at(-1);
    if (!frame) return null;
    const owner = frame.parent[frame.slot];
    if (item !== undefined) {
      frame.parent[frame.slot] = [...(Array.isArray(owner) ? owner : []), yamlScalar(item)];
      continue;
    }
    const map = asRecord(owner);
    if (!map) return null;
    const name = String(yamlScalar(key));
    map[name] = value === undefined ? {} : yamlScalar(value);
    if (value === undefined) open.push({ indent: spaces.length, parent: map, slot: name });
  }
  return asRecord(top.document);
}

function locksMatch(checkoutLockBytes: Uint8Array, installedLockText: string): boolean {
  const checkoutNorm = Buffer.from(checkoutLockBytes).toString("utf8").replaceAll("\r\n", "\n");
  // pnpm 12 writes a leading packageManager document omitted from node_modules/.pnpm/lock.yaml.
  const checkoutDoc = checkoutNorm.split("\n---\n").at(-1) ?? "";
  const installedNorm = installedLockText.replaceAll("\r\n", "\n");
  const expected = parseLockYaml(checkoutDoc);
  const actual = parseLockYaml(installedNorm);
  return expected !== null && actual !== null && NodeUtil.isDeepStrictEqual(actual, expected);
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

const requireCleanRevision = Effect.fn("CheckCapacity.requireCleanRevision")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  root: string,
  check: Check,
) {
  const file = check.kind === "test" ? check.file : undefined;
  if ((yield* cleanRevision(git, root, file)) !== check.commit)
    return yield* invalidCheck(
      "A repository check requires a clean checkout of the requested commit.",
    );
});

export const verifyRevision = Effect.fn("CheckCapacity.verifyRevision")(
  function* (git: GitVcsDriver.GitVcsDriver["Service"], root: string, check: Check) {
    yield* requireCleanRevision(git, root, check);
  },
  Effect.timeoutOrElse({
    duration: "3 seconds",
    orElse: () => Effect.fail(invalidCheck("Repository check readiness timed out.")),
  }),
);

export const verifyCheckout = Effect.fn("CheckCapacity.verifyCheckout")(
  function* (
    git: GitVcsDriver.GitVcsDriver["Service"],
    inspect: TestInspector | undefined,
    root: string,
    check: Check,
  ) {
    yield* requireCleanRevision(git, root, check);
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

export class WindowsCommitAvailableBytes extends Context.Reference<Effect.Effect<number | null>>(
  "t3/peer/WindowsCommitAvailableBytes",
  { defaultValue: () => windowsCommitAvailableBytes },
) {}

export const checkCapacityLayer = Layer.effect(
  CheckCapacity,
  Effect.gen(function* () {
    const host = yield* HostResources.HostResources;
    const platform = yield* HostProcess.Platform;
    const readCommitBytes = yield* WindowsCommitAvailableBytes;
    return Effect.gen(function* () {
      const [sample, pressure] = yield* Effect.all([host.read, host.readPressure], {
        concurrency: "unbounded",
      });
      const age = DateTime.toEpochMillis(yield* DateTime.now) - sample.sampledAt;
      if (!(
        age >= 0 &&
        age <= 15000 &&
        sample.availableMemoryBytes >= minimumPhysicalBytes &&
        sample.cpuUtilization !== null &&
        sample.cpuUtilization >= 0 &&
        sample.cpuUtilization < 0.9 &&
        pressure.memory === "none" &&
        pressure.cpu === "none" &&
        pressure.disk === "none" &&
        pressure.io === "none"
      ))
        return false;
      if (platform !== "win32") return true;
      const commitBytes = yield* readCommitBytes.pipe(Effect.orElseSucceed(() => null));
      return commitBytes !== null && commitBytes >= minimumWindowsCommitBytes;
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
        if (platform !== "win32") return null;
        const realRoot = yield* fs.realPath(root);
        if (normalize(realRoot) !== normalize(root)) return null;
        const lockPath = path.join(realRoot, "pnpm-lock.yaml");
        const checkoutLockStat = yield* fs.lstat(lockPath);
        if (checkoutLockStat.type !== "File" || Number(checkoutLockStat.size) > maxMetadataBytes)
          return null;
        const checkoutLockBytes = yield* fs.readFile(lockPath);
        const lockDigest = yield* sha256Hex(checkoutLockBytes);

        const modulesDir = path.join(realRoot, "node_modules");
        const modulesStat = yield* fs.lstat(modulesDir);
        if (modulesStat.type !== "Directory") return null;
        const vpBin = path.join(modulesDir, "vite-plus", "bin", "vp");
        const vpStat = yield* fs.lstat(vpBin);
        if (vpStat.type !== "File") return null;
        const vpReal = yield* fs.realPath(vpBin);
        const vpRel = path.relative(realRoot, vpReal);
        if (vpRel.startsWith("..") || path.isAbsolute(vpRel)) return null;

        const installedLockPath = path.join(modulesDir, ".pnpm", "lock.yaml");
        const installedLockStat = yield* fs.lstat(installedLockPath);
        if (installedLockStat.type !== "File" || Number(installedLockStat.size) > maxMetadataBytes)
          return null;
        const installedLockText = yield* fs.readFileString(installedLockPath);
        if (!locksMatch(checkoutLockBytes, installedLockText)) return null;

        const statePath = path.join(modulesDir, ".pnpm-workspace-state-v1.json");
        const stateStat = yield* fs.lstat(statePath);
        if (stateStat.type !== "File" || Number(stateStat.size) > maxMetadataBytes) return null;
        const state = parseJsonRecord(yield* fs.readFileString(statePath));
        const validation = asRecord(state?.validation);
        if (state?.filteredInstall !== false || validation?.lockfile !== lockDigest.slice(0, 32))
          return null;

        const modulesYamlPath = path.join(modulesDir, ".modules.yaml");
        const yamlStat = yield* fs.lstat(modulesYamlPath);
        if (yamlStat.type !== "File" || Number(yamlStat.size) > maxMetadataBytes) return null;
        const modulesBytes = yield* fs.readFile(modulesYamlPath);
        const modules = parseJsonRecord(Buffer.from(modulesBytes).toString("utf8"));
        const virtualStoreDir = modules?.virtualStoreDir;
        const included = asRecord(modules?.included);
        if (
          typeof virtualStoreDir !== "string" ||
          normalize(virtualStoreDir) !== normalize(path.join(modulesDir, ".pnpm")) ||
          modules?.nodeLinker !== "isolated" ||
          !Array.isArray(modules.pendingBuilds) ||
          modules.pendingBuilds.length !== 0 ||
          included?.dependencies !== true ||
          included.devDependencies !== true ||
          included.optionalDependencies !== true
        )
          return null;

        const receiptPath = path.join(modulesDir, ".jeongu-dependencies.json");
        const receiptStat = yield* fs.lstat(receiptPath).pipe(Effect.orElseSucceed(() => null));
        if (receiptStat !== null) {
          if (receiptStat.type !== "File" || Number(receiptStat.size) > maxMetadataBytes)
            return null;
          const receipt = parseJsonRecord(yield* fs.readFileString(receiptPath));
          const treeDigest = yield* sha256Hex(modulesBytes);
          if (
            typeof receipt?.checkout !== "string" ||
            normalize(receipt.checkout) !== normalize(realRoot) ||
            receipt.lock !== lockDigest ||
            receipt.tree !== treeDigest
          )
            return null;
        }

        const [sample, commitBytes] = yield* Effect.all([host.read, windowsCommitAvailableBytes], {
          concurrency: "unbounded",
        });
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
        const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
        return {
          commit: check.commit,
          receipt: { checkout: root },
          sampledAt,
          budget: { checkout: root, file: check.file, workers: measured.workers },
        };
      },
      Effect.orElseSucceed(() => null),
    );

    return inspect;
  }),
);

export const layer = Layer.merge(checkCapacityLayer, inspectTestLayer);
