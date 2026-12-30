// oxlint-disable effecttsgo/node-builtin-import -- Hashing real `.asar` bytes needs synchronous opens around Electron's `noAsar` switch.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import { JEONGU_BRAND } from "@t3tools/shared/jeonguBrand";
import * as NetService from "@t3tools/shared/Net";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { normalizeFileMetadataPath } from "@t3tools/shared/path";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { readPersistedServerRuntimeState } from "../serverRuntimeState.ts";

const RETRY_COOLDOWN_MS = 21_600_000;

/** The spec the fixture runs. `skip` names what turns submodules off; null means they are checked out. */
const FIXTURE_CASES = [
  { name: "control-unset-t3json-recursive", mode: "unset", ref: "main", skip: null },
  { name: "environment-none-t3json-recursive", mode: "environment", ref: "main", skip: "settings" },
  // `vcs.createWorktree` reports no setup stages, so only the disk and the trace can prove it.
  { name: "vcs-api-environment-none", mode: "environment", ref: "main", skip: "unreported" },
  { name: "project-none-t3json-recursive", mode: "project", ref: "main", skip: "settings" },
  { name: "control-unset-t3json-none", mode: "unset", ref: "t3json-none", skip: "t3.json" },
] as const;

/** Raise `revision` when the fixture's steps or checks change, so older receipts stop counting. */
export const QUALIFICATION_FIXTURE_DIGEST = NodeCrypto.createHash("sha256")
  .update(JSON.stringify({ revision: 2, cases: FIXTURE_CASES }))
  .digest("hex");

const ArtifactStamp = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]);
type ArtifactStamp = typeof ArtifactStamp.Type;

const PendingReceipt = Schema.Struct({
  worktreeSkipVerified: Schema.Literal(false),
  /** `[size, mtimeMs, ctimeMs, ino]` */
  artifactStamp: ArtifactStamp,
  fixtureDigest: Schema.String,
  lastAttemptMs: Schema.Number,
});

const VerifiedReceipt = Schema.Struct({
  ...PendingReceipt.fields,
  worktreeSkipVerified: Schema.Literal(true),
  serverVersion: Schema.String,
  artifactPath: Schema.String,
  /** The Linux AppImage the artifact was in. Its mount, and so `artifactPath`, is new each launch. */
  appImagePath: Schema.optional(Schema.String),
  artifactSha256: Schema.String,
  managedPolicyFingerprint: Schema.NullOr(Schema.String),
  lastSeenActivePolicy: Schema.NullOr(Schema.String),
  verifiedUtc: Schema.String,
});

/** Only a passing run records a build's identity; every other state is pending. */
const QualificationReceipt = Schema.Union([VerifiedReceipt, PendingReceipt]);
export type QualificationReceipt = typeof QualificationReceipt.Type;

const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(QualificationReceipt));
const decodeVerifiedReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(VerifiedReceipt));

const RECEIPT_FILE = "security-qualification.json";

export class QualificationIoError extends Schema.TaggedError<QualificationIoError>()(
  "QualificationIoError",
  {
    operation: Schema.Literals(["read artifact", "read receipt", "write receipt", "lock"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Build qualification could not ${this.operation} at ${this.path}.`;
  }
}

export class QualificationMissingError extends Schema.TaggedError<QualificationMissingError>()(
  "QualificationMissingError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `No passed build qualification could be read at ${this.path}. Run \`${JEONGU_BRAND.cliName} security qualify\` first.`;
  }
}

export class QualificationLockedError extends Schema.TaggedError<QualificationLockedError>()(
  "QualificationLockedError",
  { lockPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Another build qualification holds ${this.lockPath}. If none is running, remove that file and retry.`;
  }
}

export class QualificationCooldownError extends Schema.TaggedError<QualificationCooldownError>()(
  "QualificationCooldownError",
  { lastAttemptMs: Schema.Number },
) {
  override get message(): string {
    return "The last build qualification did not pass. Use --retest to retry now.";
  }
}

export class QualificationFixtureError extends Schema.TaggedError<QualificationFixtureError>()(
  "QualificationFixtureError",
  { stage: Schema.String, failedChecks: Schema.Array(Schema.String) },
) {
  override get message(): string {
    const checks =
      this.failedChecks.length === 0 ? "" : ` Failed: ${this.failedChecks.join("; ")}.`;
    return `Build qualification stopped at ${this.stage}.${checks}`;
  }
}

export class QualificationUnsupportedBuildError extends Schema.TaggedError<QualificationUnsupportedBuildError>()(
  "QualificationUnsupportedBuildError",
  { entrypoint: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return "Only a packaged JeonGu desktop app (server.asar or app.asar) or a standalone t3 binary can be qualified. This server runs from a script that loads the rest of its code from other files, so no single file identifies the build.";
  }
}

export class QualificationTargetError extends Schema.TaggedError<QualificationTargetError>()(
  "QualificationTargetError",
  { executablePath: Schema.String, asarPath: Schema.String },
) {
  override get message(): string {
    return `${this.asarPath} is not the server archive of ${this.executablePath}.`;
  }
}

export class QualificationRejectedError extends Schema.TaggedError<QualificationRejectedError>()(
  "QualificationRejectedError",
  {
    mismatch: Schema.Literals([
      "unverified receipt",
      "fixture",
      "server version",
      "managed policy",
      "artifact",
      "artifact newer than the running server",
    ]),
  },
) {
  override get message(): string {
    return `This build does not match its qualification: ${this.mismatch}.`;
  }
}

/** Electron treats `.asar` files as folders unless `noAsar` is set when a call starts. */
const onRealFile = <A>(call: () => A): A => {
  const host = process as NodeJS.Process & { noAsar?: boolean | undefined };
  const previous = host.noAsar;
  host.noAsar = true;
  try {
    return call();
  } finally {
    host.noAsar = previous;
  }
};

const artifactError = (path: string) => (cause: unknown) =>
  new QualificationIoError({ operation: "read artifact", path, cause });

export const readArtifactStamp = Effect.fn("qualify.readArtifactStamp")((artifactPath: string) =>
  Effect.try({
    try: (): ArtifactStamp => {
      const stat = onRealFile(() => NodeFS.statSync(artifactPath));
      return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino];
    },
    catch: artifactError(artifactPath),
  }),
);

export const hashQualificationArtifact = Effect.fn("qualify.hashQualificationArtifact")(
  (artifactPath: string) =>
    Effect.tryPromise({
      try: async () => {
        const fd = onRealFile(() => NodeFS.openSync(artifactPath, "r"));
        const hash = NodeCrypto.createHash("sha256");
        for await (const chunk of NodeFS.createReadStream(artifactPath, { fd })) hash.update(chunk);
        return hash.digest("hex");
      },
      catch: artifactError(artifactPath),
    }),
);

/** Whether a receipt is for this installation; its contents are checked by hash, not here. */
export const isQualifiedInstallation = (
  receipt: Pick<typeof VerifiedReceipt.Type, "artifactPath" | "appImagePath">,
  build: { readonly artifactPath: string; readonly appImagePath?: string | undefined },
) =>
  receipt.appImagePath !== undefined && build.appImagePath !== undefined
    ? receipt.appImagePath === build.appImagePath
    : normalizeFileMetadataPath(receipt.artifactPath) ===
      normalizeFileMetadataPath(build.artifactPath);

const sameStamp = (left: ArtifactStamp, right: ArtifactStamp) =>
  left.every((value, index) => value === right[index]);

export const verifyQualificationReceipt = Effect.fn("qualify.verifyQualificationReceipt")(
  function* (input: {
    readonly receipt: QualificationReceipt;
    readonly artifactPath: string;
    readonly runtime: {
      readonly serverVersion: string;
      readonly managedPolicyFingerprint: string | null;
    };
    readonly processCreateTimeMs?: number | undefined;
    readonly expectedFixtureDigest?: string | undefined;
  }) {
    const { receipt, artifactPath, runtime, processCreateTimeMs } = input;
    const fixtureDigest = input.expectedFixtureDigest ?? QUALIFICATION_FIXTURE_DIGEST;
    if (receipt.worktreeSkipVerified !== true) {
      return yield* new QualificationRejectedError({ mismatch: "unverified receipt" });
    }
    const mismatch = (
      [
        ["fixture", receipt.fixtureDigest, fixtureDigest],
        ["server version", receipt.serverVersion, runtime.serverVersion],
        ["managed policy", receipt.managedPolicyFingerprint, runtime.managedPolicyFingerprint],
      ] as const
    ).find(([, recorded, actual]) => recorded !== actual);
    if (mismatch) return yield* new QualificationRejectedError({ mismatch: mismatch[0] });
    const stamp = yield* readArtifactStamp(artifactPath);
    if (
      processCreateTimeMs !== undefined &&
      !(Math.max(stamp[1], stamp[2]) <= processCreateTimeMs)
    ) {
      return yield* new QualificationRejectedError({
        mismatch: "artifact newer than the running server",
      });
    }
    const hash = yield* hashQualificationArtifact(artifactPath);
    if (
      hash !== receipt.artifactSha256 ||
      !sameStamp(stamp, yield* readArtifactStamp(artifactPath))
    ) {
      return yield* new QualificationRejectedError({ mismatch: "artifact" });
    }
    return receipt;
  },
);

/** The receipt of a build that passed. Missing, damaged and pending ones all fail. */
export const readQualificationReceipt = Effect.fn("qualify.readQualificationReceipt")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const receiptPath = (yield* Path.Path).join(stateDir, RECEIPT_FILE);
  return yield* fs.readFileString(receiptPath).pipe(
    Effect.flatMap((text) => decodeVerifiedReceipt(text)),
    Effect.mapError((cause) => new QualificationMissingError({ path: receiptPath, cause })),
  );
});

const decodeTraceEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ event: Schema.String, argv: Schema.optional(Schema.Unknown) }),
  ),
);
const decodeStartArgv = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.NonEmptyString));

/** Reads the commands git started after `fromByte`. A malformed line or start fails, since it could hide one. */
export const parseGitTrace2Commands = Effect.fn("qualify.parseGitTrace2Commands")(function* (
  trace: Uint8Array,
  fromByte: number,
) {
  const lines = new TextDecoder().decode(trace.subarray(fromByte)).split("\n");
  const events = yield* Effect.forEach(
    lines.filter((line) => line.trim() !== ""),
    (line) => decodeTraceEvent(line),
  );
  const commands = yield* Effect.forEach(
    events.filter(({ event }) => event === "start"),
    ({ argv }) => decodeStartArgv(argv),
  );
  return {
    worktreeAdded: commands.some((argv) => argv.includes("worktree") && argv.includes("add")),
    submoduleUpdates: commands.filter(
      (argv) =>
        argv.some((arg) => arg === "submodule" || arg === "submodule--helper") &&
        argv.includes("update"),
    ),
  };
});

/** A build whose server code is all in one file, so that file's hash identifies what the fixture tests. */
export type QualificationTarget =
  | {
      readonly kind: "packaged-asar";
      readonly executablePath: string;
      /** Must be the server archive in this executable's own resources folder. */
      readonly asarPath: string;
      /** The canonical path of the Linux AppImage both are mounted from. */
      readonly appImagePath?: string | undefined;
    }
  | {
      /** The single-file `t3`, which takes its commands directly. */
      readonly kind: "standalone-binary";
      readonly executablePath: string;
    };

const SERVER_ENTRY = "apps/server/dist/bin.mjs";

/** Where the desktop app ships its server: Windows gives it an archive of its own. */
const packagedLayout = (platform: NodeJS.Platform) => ({
  archive: platform === "win32" ? "server.asar" : "app.asar",
  resources: platform === "darwin" ? "../Resources" : "resources",
});

/** The desktop build whose server entry is `entrypoint`; undefined for any other script. */
const packagedTarget = Effect.fnUntraced(function* (
  executablePath: string,
  entrypoint: string | undefined,
  appImage: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { archive } = packagedLayout(platform);
  if (!entrypoint?.endsWith(`${path.sep}${path.join(archive, SERVER_ENTRY)}`)) return undefined;
  const asarPath = path.resolve(entrypoint, "../../../..");
  // One that is gone identifies nothing, which leaves the path to compare.
  const appImagePath =
    platform === "linux" && appImage
      ? yield* fs.realPath(appImage).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  return {
    kind: "packaged-asar",
    executablePath,
    asarPath,
    ...(appImagePath === undefined ? {} : { appImagePath }),
  } satisfies QualificationTarget;
});

/** The build running this process. */
export const resolveCurrentQualificationTarget = Effect.fn(
  "qualify.resolveCurrentQualificationTarget",
)(function* () {
  const { command, entrypoint } = yield* resolveSelfInvocation();
  if (yield* HostProcess.IsExecutable) {
    return { kind: "standalone-binary", executablePath: command } satisfies QualificationTarget;
  }
  const { APPIMAGE } = yield* HostProcess.Environment;
  const target = yield* packagedTarget(command, entrypoint, APPIMAGE);
  return target ?? (yield* new QualificationUnsupportedBuildError({ entrypoint }));
});

/** Resolves paths here because the fixture runs in another folder, where a relative one names another file. */
export const resolveTarget = Effect.fn("qualify.resolveTarget")(function* (
  target: QualificationTarget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executablePath = path.resolve(target.executablePath);
  if (target.kind === "standalone-binary") {
    return {
      executablePath,
      entryArgs: [],
      artifactPath: executablePath,
      appImagePath: undefined,
    };
  }
  const artifactPath = path.resolve(target.asarPath);
  const { archive, resources } = packagedLayout(yield* HostProcess.Platform);
  const realPath = (location: string) =>
    fs.realPath(location).pipe(Effect.mapError(artifactError(location)));
  const installation = path.dirname(yield* realPath(executablePath));
  if (
    path.basename(artifactPath) !== archive ||
    (yield* realPath(path.dirname(artifactPath))) !==
      (yield* realPath(path.join(installation, resources)))
  ) {
    return yield* new QualificationTargetError({ executablePath, asarPath: artifactPath });
  }
  return {
    executablePath,
    entryArgs: [path.join(artifactPath, SERVER_ENTRY)],
    artifactPath,
    appImagePath: target.appImagePath,
  };
});

/** The build a process runs. Anything but a packaged server's own launch counts as its executable. */
export const resolveProcessQualificationTarget = Effect.fn(
  "qualify.resolveProcessQualificationTarget",
)(function* (image: {
  readonly executablePath: string;
  readonly args: ReadonlyArray<string>;
  readonly appImagePath?: string | undefined;
}) {
  const path = yield* Path.Path;
  // The desktop app loads its compile cache before the server.
  const preload = image.args[0] === "--require" ? image.args[1] : undefined;
  const entrypoint = image.args[preload === undefined ? 0 : 2];
  const packaged = yield* packagedTarget(image.executablePath, entrypoint, image.appImagePath);
  const trusted =
    packaged !== undefined &&
    (preload === undefined ||
      path.resolve(preload).startsWith(`${path.dirname(packaged.asarPath)}${path.sep}`));
  return yield* resolveTarget(
    trusted ? packaged : { kind: "standalone-binary", executablePath: image.executablePath },
  );
});

export interface QualificationFixtureResult {
  readonly passed: boolean;
  readonly fixtureDigest: string;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly ok: boolean }>;
  readonly runtime: {
    readonly serverVersion: string;
    readonly managedPolicyFingerprint: string | null;
    readonly artifactSha256: string;
  };
}

// An allowlist, so SSH_AUTH_SOCK, GITHUB_TOKEN, GH_TOKEN and other inherited secrets never reach an isolated server.
const WINDOWS_ENV_KEYS =
  "SystemRoot SystemDrive windir ComSpec PATHEXT PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS OS ProgramFiles ProgramData".split(
    " ",
  );

/** What any program needs from this host to run, without PATH. */
export const hostRuntimeEnvironment = Effect.gen(function* () {
  const hostEnv = yield* HostProcess.Environment;
  return (yield* HostProcess.isWindows)
    ? Object.fromEntries(WINDOWS_ENV_KEYS.map((key) => [key, hostEnv[key]]))
    : {};
});

/**
 * A new temporary folder that is removed with the scope, after anything started in it since, unless
 * `keep` then answers true.
 */
export const makeIsolatedRunDir = Effect.fn("qualify.makeIsolatedRunDir")(function* (
  options: { readonly prefix: string; readonly directory?: string },
  keep: () => boolean = () => false,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(fs.makeTempDirectory(options), (directory) =>
    Effect.suspend(() =>
      keep()
        ? Effect.void
        : // Windows can hold a stopped server's files for a moment.
          fs.remove(directory, { recursive: true, force: true }).pipe(
            Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 10 }),
            Effect.ignore({
              log: "Warn",
              message: `Could not remove ${directory}. Delete it yourself.`,
            }),
          ),
    ),
  );
});

/** Creates an empty home in `runDir`. `env` has everything a server in it gets from this host but PATH. */
export const prepareIsolatedHome = Effect.fn("qualify.prepareIsolatedHome")(function* (
  runDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(runDir, "home");
  const baseDir = path.join(runDir, "t3-home");
  const temp = path.join(runDir, "tmp");
  const appData = path.join(home, "AppData", "Roaming");
  const localAppData = path.join(home, "AppData", "Local");
  yield* Effect.forEach([baseDir, temp, appData, localAppData], (directory) =>
    fs.makeDirectory(directory, { recursive: true }),
  );
  const env = {
    ...(yield* hostRuntimeEnvironment),
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    T3CODE_TELEMETRY_ENABLED: "false",
  };
  return { home, baseDir, env };
});

/** The record a server writes once it listens. Fails when it exits first or takes over a minute. */
export const awaitServerRuntimeState = (
  server: Pick<ChildProcessSpawner.ChildProcessHandle, "exitCode">,
  statePath: string,
) =>
  readPersistedServerRuntimeState(statePath).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 240 }),
    Effect.raceFirst(Effect.flatMap(server.exitCode, (exitCode) => Effect.fail({ exitCode }))),
  );

const TicketResponse = Schema.Struct({ ticket: Schema.String });
const ProjectFile = Schema.fromJsonString(Schema.Struct({ worktreeSubmodules: Schema.String }));
const decodeProjectFile = Schema.decodeUnknownEffect(ProjectFile);

const runFixtureIn = Effect.fn("qualify.runFixtureIn")(function* (
  target: Effect.Success<ReturnType<typeof resolveTarget>>,
  runDir: string,
  enterStage: (stage: string) => void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const net = yield* NetService.NetService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windows = (yield* HostProcess.Platform) === "win32";
  const hostEnv = yield* HostProcess.Environment;

  const { home, baseDir, env: isolatedEnv } = yield* prepareIsolatedHome(runDir);
  const trace = path.join(runDir, "git-trace2.jsonl");
  const sub = path.join(runDir, "fixture-sub");
  const superproject = path.join(runDir, "fixture-super");
  yield* Effect.forEach([sub, superproject], (directory) => fs.makeDirectory(directory));
  yield* fs.writeFileString(
    path.join(home, ".gitconfig"),
    `[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n[trace2]\n\teventTarget = "${trace.replaceAll("\\", "/")}"\n`,
  );

  enterStage("git lookup");
  const git = yield* Effect.fromNullishOr(yield* resolveCommandPath("git"));
  const systemRoot = hostEnv.SystemRoot ?? "C:\\Windows";
  const env = {
    ...isolatedEnv,
    PATH: windows
      ? [path.dirname(git), path.join(systemRoot, "System32"), systemRoot].join(";")
      : [path.dirname(git), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    ELECTRON_RUN_AS_NODE: "1",
  };

  // Not ProcessRunner: it merges this process's environment, secrets included, into the child's.
  const run = Effect.fn("qualify.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { cwd, env, stdin: "ignore", stderr: "ignore" }),
    );
    const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    const exitCode = yield* child.exitCode;
    if (exitCode !== 0) return yield* Effect.fail({ exitCode });
    return output.trimEnd();
  }, Effect.scoped);
  const t3 = (...args: ReadonlyArray<string>) =>
    run(target.executablePath, [...target.entryArgs, ...args, "--base-dir", baseDir], runDir);
  const gitIn = (cwd: string, ...args: ReadonlyArray<string>) => run(git, args, cwd);

  enterStage("local repositories");
  const projectFilePath = path.join(superproject, "t3.json");
  yield* gitIn(sub, "init", "-q");
  yield* fs.writeFileString(path.join(sub, "SUB_MARKER.txt"), "benign submodule content\n");
  yield* gitIn(sub, "add", "-A");
  yield* gitIn(sub, "commit", "-qm", "sub");
  yield* gitIn(superproject, "init", "-q");
  yield* gitIn(superproject, "submodule", "add", "-q", sub.replaceAll("\\", "/"), "vendor/sub");
  yield* fs.writeFileString(projectFilePath, `{"worktreeSubmodules":"recursive"}\n`);
  yield* gitIn(superproject, "add", "-A");
  yield* gitIn(superproject, "commit", "-qm", "t3.json recursive");
  yield* gitIn(superproject, "checkout", "-qb", "t3json-none");
  yield* fs.writeFileString(projectFilePath, `{"worktreeSubmodules":"none"}\n`);
  yield* gitIn(superproject, "commit", "-qam", "t3.json none");
  yield* gitIn(superproject, "checkout", "-q", "main");

  enterStage("server startup");
  const port = yield* net.reserveLoopbackPort("127.0.0.1");
  const origin = `http://127.0.0.1:${port}`;
  const serveArgs = ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"];
  const server = yield* spawner.spawn(
    ChildProcess.make(
      target.executablePath,
      [...target.entryArgs, ...serveArgs, "--base-dir", baseDir],
      {
        cwd: runDir,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        forceKillAfter: "10 seconds",
      },
    ),
  );
  const state = yield* awaitServerRuntimeState(
    server,
    path.join(baseDir, "userdata", "server-runtime.json"),
  );
  const { serverVersion, managedPolicy } = state;
  if (
    state.pid !== server.pid ||
    state.origin !== origin ||
    serverVersion === undefined ||
    managedPolicy === undefined
  ) {
    enterStage("server identity");
    return yield* Effect.fail("server identity mismatch");
  }
  yield* waitForHttpReady({
    baseUrl: origin,
    path: "/.well-known/t3/environment",
    makeError: ({ attempt }) => ({ attempt }),
  });
  const artifactSha256 = yield* hashQualificationArtifact(target.artifactPath);

  enterStage("project registration");
  const added = yield* t3("project", "add", superproject, "--title", "fixture");
  const projectId = ProjectId.make(
    yield* Effect.fromNullishOr(/Added project (\S+) \(/.exec(added)?.[1]),
  );

  enterStage("sign-in");
  const token = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "10m").pipe(
    Effect.map((output) => Redacted.make(output.split(/\r?\n/).at(-1) ?? "")),
  );
  const { ticket } = yield* http
    .execute(
      HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(token),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(TicketResponse)),
    );
  const socketUrl = `ws://127.0.0.1:${port}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(socketUrl).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
      ),
      Layer.provide(RpcSerialization.layerJson),
    ),
  );
  const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));

  // The everyday host's setting is edited on disk, so the global case goes through settings.json too.
  const skipInSettingsFile = writeFileStringAtomically({
    filePath: path.join(baseDir, "userdata", "settings.json"),
    contents: `{"worktreeSubmodules":"none"}\n`,
  }).pipe(
    Effect.andThen(
      rpc[WS_METHODS.serverGetSettings]({}).pipe(
        Effect.filterOrFail((settings) => settings.worktreeSubmodules === "none"),
        Effect.retry({ schedule: Schedule.spaced("150 millis"), times: 40 }),
      ),
    ),
  );
  const applyMode = (mode: (typeof FIXTURE_CASES)[number]["mode"]) =>
    mode === "environment"
      ? skipInSettingsFile
      : rpc[WS_METHODS.serverUpdateSettings]({
          patch: {
            worktreeSubmodules: null,
            projectSettingsOverrides: {
              [projectId]: mode === "unset" ? null : { worktreeSubmodules: "none" },
            },
          },
        });

  /** The call the app makes to start a thread in a new worktree. No message, so no agent starts. */
  const launch = Effect.fn("qualify.launch")(function* (name: string, baseRef: string) {
    const threadId = ThreadId.make(`qualify-${name}`);
    const [finished] = yield* Effect.all(
      [
        rpc[WS_METHODS.subscribeWorktreeSetup]({ threadId }).pipe(
          Stream.filter(
            (snapshot): snapshot is WorktreeSetupSnapshot =>
              snapshot !== null &&
              snapshot.endedAt !== null &&
              snapshot.stages.some(({ id, status }) => id === "submodules" && status !== "running"),
          ),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        ),
        rpc[ORCHESTRATION_V2_WS_METHODS.launchThread]({
          commandId: CommandId.make(`qualify-launch-${name}`),
          threadId,
          projectId,
          title: name,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "unused-no-message",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            branch: `check/${name}`,
            startFromOrigin: false,
          },
        }),
      ],
      { concurrency: "unbounded" },
    );
    return {
      worktree: yield* Effect.fromNullishOr(finished.worktreePath),
      submodules: finished.stages.find(({ id }) => id === "submodules"),
    };
  });

  const createWorktree = (name: string, refName: string) =>
    rpc[WS_METHODS.vcsCreateWorktree]({
      cwd: superproject,
      refName,
      newRefName: `check/${name}`,
      path: null,
    }).pipe(Effect.map((made) => ({ worktree: made.worktree.path, submodules: undefined })));

  const checks: Array<QualificationFixtureResult["checks"][number]> = [];
  for (const { name, mode, ref, skip } of FIXTURE_CASES) {
    enterStage(name);
    const check = (claim: string, ok: boolean) => checks.push({ name: `${name}: ${claim}`, ok });
    yield* applyMode(mode);
    const fromByte = Number((yield* fs.stat(trace)).size);
    const { worktree, submodules } =
      skip === "unreported" ? yield* createWorktree(name, ref) : yield* launch(name, ref);
    const traced = yield* parseGitTrace2Commands(yield* fs.readFile(trace), fromByte);
    const projectFile = yield* decodeProjectFile(
      yield* fs.readFileString(path.join(worktree, "t3.json")),
    );
    const marker = yield* fs.exists(path.join(worktree, "vendor", "sub", "SUB_MARKER.txt"));
    const status = yield* gitIn(worktree, "submodule", "status");
    const initialized = skip === null;
    const expected = initialized ? "submodule checked out" : "submodule left out";
    check("git worktree add traced", traced.worktreeAdded);
    check(`${expected}, by git trace`, traced.submoduleUpdates.length > 0 === initialized);
    check(`${expected}, by file`, marker === initialized);
    check(`${expected}, by status`, status !== "" && !status.startsWith("-") === initialized);
    check(
      "t3.json as committed",
      projectFile.worktreeSubmodules === (ref === "main" ? "recursive" : "none"),
    );
    if (skip === "unreported") continue;
    check(
      `${expected}, by setup stage`,
      initialized
        ? submodules?.status === "done"
        : submodules?.status === "skipped" && submodules.detail === `disabled in ${skip}`,
    );
  }
  const result: QualificationFixtureResult = {
    passed: checks.every(({ ok }) => ok),
    fixtureDigest: QUALIFICATION_FIXTURE_DIGEST,
    checks,
    runtime: {
      serverVersion,
      managedPolicyFingerprint: managedPolicy?.fingerprint ?? null,
      artifactSha256,
    },
  };
  return result;
});

/**
 * Starts the build on loopback with its own home and drives it through every way a worktree is made.
 * Without `workDir` it uses a temporary folder and removes it afterwards.
 */
export const runWorktreeQualificationFixture = Effect.fn("qualify.runWorktreeQualificationFixture")(
  function* (target: QualificationTarget, options?: { readonly workDir?: string | undefined }) {
    const fs = yield* FileSystem.FileSystem;
    let stage = "setup";
    return yield* Effect.gen(function* () {
      const runDir = options?.workDir ?? (yield* makeIsolatedRunDir({ prefix: "t3-qualify-" }));
      return yield* runFixtureIn(
        yield* resolveTarget(target),
        yield* fs.realPath(runDir),
        (next) => {
          stage = next;
        },
      );
    }).pipe(
      Effect.scoped,
      Effect.timeout("7 minutes"),
      // oxlint-disable-next-line t3code/require-error-cause -- Child output and socket failures can hold the session token.
      Effect.mapError(() => new QualificationFixtureError({ stage, failedChecks: [] })),
    );
  },
);

/** Runs the fixture against a build unless its receipt already vouches for it. */
export const qualifyBuild = Effect.fn("qualify.qualifyBuild")(function* (input: {
  readonly target: QualificationTarget;
  readonly stateDir: string;
  readonly receiptPath?: string | undefined;
  readonly retest?: boolean | undefined;
  /** The running server's policy: null when it has none, omitted when no server runs. */
  readonly activeManagedPolicyFingerprint?: string | null | undefined;
  readonly runFixture?: typeof runWorktreeQualificationFixture | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const build = yield* resolveTarget(input.target);
  const { artifactPath, appImagePath } = build;
  const activePolicy = input.activeManagedPolicyFingerprint;
  const receiptPath = input.receiptPath ?? path.join(input.stateDir, RECEIPT_FILE);
  const lockPath = `${receiptPath}.lock`;
  const lockError = (cause: unknown) =>
    new QualificationIoError({ operation: "lock", path: lockPath, cause });

  yield* fs
    .makeDirectory(path.dirname(receiptPath), { recursive: true })
    .pipe(Effect.mapError(lockError));
  yield* Effect.acquireRelease(
    fs
      .writeFileString(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.mapError((cause) =>
          cause.reason._tag === "AlreadyExists"
            ? new QualificationLockedError({ lockPath, cause })
            : lockError(cause),
        ),
      ),
    () => fs.remove(lockPath).pipe(Effect.ignore({ log: true })),
  );

  const writeReceipt = <Receipt extends QualificationReceipt>(receipt: Receipt) =>
    writeFileStringAtomically({
      filePath: receiptPath,
      contents: `${JSON.stringify(receipt, null, 2)}\n`,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new QualificationIoError({ operation: "write receipt", path: receiptPath, cause }),
      ),
      Effect.as(receipt),
    );

  const artifactStamp = yield* readArtifactStamp(artifactPath);
  // An unreadable receipt vouches for nothing, so it is replaced like a missing one.
  const prior = yield* fs.readFileString(receiptPath).pipe(
    Effect.map(decodeReceipt),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<QualificationReceipt>()),
    ),
    Effect.mapError(
      (cause) => new QualificationIoError({ operation: "read receipt", path: receiptPath, cause }),
    ),
  );
  const lastAttemptMs = yield* Clock.currentTimeMillis;
  const artifactSha256 = yield* hashQualificationArtifact(artifactPath);
  if (
    !input.retest &&
    Option.isSome(prior) &&
    prior.value.fixtureDigest === QUALIFICATION_FIXTURE_DIGEST
  ) {
    const receipt = prior.value;
    if (!receipt.worktreeSkipVerified) {
      if (
        sameStamp(receipt.artifactStamp, artifactStamp) &&
        lastAttemptMs - receipt.lastAttemptMs < RETRY_COOLDOWN_MS
      ) {
        return yield* new QualificationCooldownError({ lastAttemptMs: receipt.lastAttemptMs });
      }
    } else if (
      isQualifiedInstallation(receipt, build) &&
      receipt.artifactSha256 === artifactSha256 &&
      (activePolicy === undefined || activePolicy === receipt.lastSeenActivePolicy)
    ) {
      return { status: "already-qualified" as const, receipt };
    }
  }

  const attempt = {
    artifactStamp,
    fixtureDigest: QUALIFICATION_FIXTURE_DIGEST,
    lastAttemptMs,
  };
  yield* writeReceipt({ ...attempt, worktreeSkipVerified: false });

  const result = yield* (input.runFixture ?? runWorktreeQualificationFixture)(input.target);
  const failedChecks = result.checks.filter(({ ok }) => !ok).map(({ name }) => name);
  if (!result.passed || result.checks.length === 0 || failedChecks.length > 0) {
    return yield* new QualificationFixtureError({ stage: "fixture checks", failedChecks });
  }
  if (result.fixtureDigest !== QUALIFICATION_FIXTURE_DIGEST) {
    return yield* new QualificationRejectedError({ mismatch: "fixture" });
  }
  if (
    result.runtime.artifactSha256 !== artifactSha256 ||
    (yield* hashQualificationArtifact(artifactPath)) !== artifactSha256 ||
    !sameStamp(yield* readArtifactStamp(artifactPath), artifactStamp)
  ) {
    return yield* new QualificationRejectedError({ mismatch: "artifact" });
  }
  const receipt = yield* writeReceipt({
    ...attempt,
    worktreeSkipVerified: true as const,
    serverVersion: result.runtime.serverVersion,
    artifactPath,
    ...(appImagePath === undefined ? {} : { appImagePath }),
    artifactSha256,
    managedPolicyFingerprint: result.runtime.managedPolicyFingerprint,
    lastSeenActivePolicy: activePolicy ?? null,
    verifiedUtc: DateTime.formatIso(yield* DateTime.now),
  });
  return { status: "qualified" as const, receipt };
}, Effect.scoped);
