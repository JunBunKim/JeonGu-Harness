import * as HostProcess from "@t3tools/shared/HostProcess";
import { JEONGU_BRAND } from "@t3tools/shared/jeonguBrand";
import { tailscaleServeOffArgs, type TailscaleProgram } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { readActiveTailscaleRoutesTo } from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  readLiveServerRuntimeState,
  type PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { readVerifiedServerSettings } from "../serverSettings.ts";
import {
  isLoopbackAddress,
  queryPidTcpListeners,
  readProcessImage,
  scanProcessTreeForbiddenEnv,
  verifyLoopbackOnlyListeners,
  type TcpListener,
} from "./processInspection.ts";
import {
  hostRuntimeEnvironment,
  isQualifiedInstallation,
  readQualificationReceipt,
  resolveProcessQualificationTarget,
  verifyQualificationReceipt,
} from "./qualify.ts";
import { TailscaleHost, tailscaleDaemonState } from "./tailscaleHost.ts";
import { scrubPathForUntrusted, validateUntrustedRepoPath } from "./untrustedPath.ts";

const CREDENTIAL_NAMES: ReadonlySet<string> = new Set(HostProcess.GIT_CREDENTIAL_ENV_NAMES);

export class SecurityCheckError extends Schema.TaggedError<SecurityCheckError>()(
  "SecurityCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

type VerifiedReceipt = Effect.Success<ReturnType<typeof readQualificationReceipt>>;

export const requireQualifiedArtifact = (
  build: { readonly artifactPath: string; readonly appImagePath?: string | undefined },
  receipt: VerifiedReceipt,
) =>
  isQualifiedInstallation(receipt, build)
    ? Effect.void
    : Effect.fail(
        new SecurityCheckError({
          detail: `The qualified build is ${receipt.appImagePath ?? receipt.artifactPath}, not ${build.appImagePath ?? build.artifactPath}. Run \`${JEONGU_BRAND.cliName} security qualify\` with the build you use.`,
        }),
      );

/** What the server's own record says about who can reach it. */
const recordedExposure = ({
  boundHost,
  connectTunnel,
  tailscaleServeEnabled,
}: PersistedServerRuntimeState) => {
  if (boundHost == null || !isLoopbackAddress(boundHost)) {
    return `it listens on ${boundHost ?? "an address it did not record"}`;
  }
  if (connectTunnel != null) return "T3 Connect is on";
  return tailscaleServeEnabled === false ? null : "Tailscale Serve is on, or was not recorded";
};

/** Where and with what a check may start a program: nothing in it may come from a repository. */
export interface ProbeContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const refuseTailscaleRoute = Effect.fn("preflight.refuseTailscaleRoute")(function* (
  { address, port }: TcpListener,
  program: TailscaleProgram,
) {
  // Tailscale's config names an IPv4-mapped address by its IPv4 one.
  const [, high, low] = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(address) ?? [];
  const host =
    high === undefined || low === undefined
      ? address
      : [high, low]
          .flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 255])
          .join(".");
  const [route] = yield* readActiveTailscaleRoutesTo({ host, port }, program).pipe(
    Effect.mapError(
      (cause) =>
        new SecurityCheckError({
          detail:
            "Tailscale did not say whether it forwards to the server, so other computers may be able to reach it. Check that `tailscale serve status` works.",
          cause,
        }),
    ),
  );
  if (route === undefined) return;
  const off = tailscaleServeOffArgs(route);
  return yield* new SecurityCheckError({
    detail: `Other computers may be able to reach the server: Tailscale Serve forwards its port ${route.servePort} here. ${
      off === undefined
        ? "Stop the `tailscale serve` command that does."
        : `Turn that off with \`tailscale ${off.join(" ")}\`.`
    }`,
  });
});

/** `t3 pair --tailscale` can publish a running server, which its record does not show. */
const refuseTailscaleRoutes = Effect.fn("preflight.refuseTailscaleRoutes")(function* (
  listeners: ReadonlyArray<TcpListener>,
  probe: ProbeContext,
) {
  const executable = yield* (yield* TailscaleHost).findCli(probe.env.PATH ?? "");
  if (executable !== null) {
    const program = { ...probe, executable };
    return yield* Effect.forEach(listeners, (listener) => refuseTailscaleRoute(listener, program), {
      discard: true,
    });
  }
  // Routes outlive the CLI: the daemon keeps them and forwards on its own.
  const daemon = yield* tailscaleDaemonState;
  if (daemon === "absent") return;
  return yield* new SecurityCheckError({
    detail:
      daemon === "running"
        ? "Tailscale is running, but its `tailscale` command was not found, so it could not be asked whether it forwards to the server. Install the command in its usual place, or stop Tailscale."
        : "The `tailscale` command was not found, and this computer's processes could not all be listed, so Tailscale may be forwarding to the server.",
  });
});

/**
 * Fails unless the recorded server is the qualified build, answers only this computer, and holds no
 * Git credential in any of its processes. The operating system is asked about each, not the record.
 */
export const verifyRunningServer = Effect.fn("preflight.verifyRunningServer")(function* (
  runtime: PersistedServerRuntimeState,
  receipt: VerifiedReceipt,
  probe: ProbeContext,
) {
  const { pid, port, startedAt, serverVersion, managedPolicy } = runtime;
  const exposure = recordedExposure(runtime);
  if (exposure !== null) {
    return yield* new SecurityCheckError({
      detail: `Other computers may be able to reach the server: ${exposure}.`,
    });
  }
  if (serverVersion === undefined || managedPolicy === undefined) {
    return yield* new SecurityCheckError({
      detail: "The server did not record its version and managed policy. Restart it.",
    });
  }
  const image = yield* readProcessImage(pid);
  // A server writes its record once it runs, so a process created later only took over its pid. No
  // tolerance is needed: where the system reports start times coarsely, it rounds them down.
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs) || image.createTimeMs > startedAtMs) {
    return yield* new SecurityCheckError({
      detail: `The server's record was not written by process ${pid}: it gives no valid time, or one before the process began. Restart JeonGu.`,
    });
  }
  const build = yield* resolveProcessQualificationTarget(image);
  yield* requireQualifiedArtifact(build, receipt);
  yield* verifyQualificationReceipt({
    receipt,
    artifactPath: build.artifactPath,
    runtime: { serverVersion, managedPolicyFingerprint: managedPolicy?.fingerprint ?? null },
    processCreateTimeMs: image.createTimeMs,
  });
  const listeners = yield* queryPidTcpListeners(pid);
  yield* verifyLoopbackOnlyListeners({ pid, expectedPort: port, listeners });
  yield* refuseTailscaleRoutes(listeners, probe);
  const { processCount } = yield* scanProcessTreeForbiddenEnv({ rootPid: pid });
  if ((yield* readProcessImage(pid)).createTimeMs !== image.createTimeMs) {
    return yield* new SecurityCheckError({ detail: "The server restarted during the check." });
  }
  return { serverVersion, pid, port, processCount };
});

const verifySettings = Effect.fn("preflight.verifySettings")(function* () {
  const settings = yield* readVerifiedServerSettings;
  if (settings.worktreeSubmodules !== "none") {
    return yield* new SecurityCheckError({
      detail:
        "New worktrees may check out submodules. Set Submodules to Skip in this server's settings.",
    });
  }
  for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    if ((overrides.worktreeSubmodules ?? "none") === "none") continue;
    return yield* new SecurityCheckError({
      detail: `Project ${projectId} checks out submodules in new worktrees. Set Submodules to Skip in its settings.`,
    });
  }
  for (const [instanceId, { environment = [] }] of Object.entries(settings.providerInstances)) {
    const variable = environment.find(({ name }) => CREDENTIAL_NAMES.has(name.toUpperCase()));
    if (variable === undefined) continue;
    return yield* new SecurityCheckError({
      detail: `Provider ${instanceId} gives its agents ${variable.name}. Remove that variable.`,
    });
  }
});

/**
 * The caller's PATH without anything from the outermost repository around its folder, which may be
 * the one not trusted. Empty when that folder cannot be checked.
 */
const callerPath = Effect.fn("preflight.callerPath")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { PATH, Path: windowsPath, path: otherPath } = yield* HostProcess.Environment;
    const folder = yield* HostProcess.WorkingDirectory;
    let root = folder;
    for (let above = folder; above !== path.dirname(above); above = path.dirname(above)) {
      if (yield* fs.exists(path.join(above, ".git"))) root = above;
    }
    return yield* scrubPathForUntrusted(
      PATH ?? windowsPath ?? otherPath ?? "",
      yield* validateUntrustedRepoPath(root),
    );
  },
  Effect.orElseSucceed(() => ""),
);

/** Checks the everyday server only. It never looks at a repository. */
export const runSecurityPreflight = Effect.fn("preflight.run")(function* () {
  const path = yield* Path.Path;
  const { stateDir, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* verifySettings();
  const runtime = Option.getOrUndefined(yield* readLiveServerRuntimeState(serverRuntimeStatePath));
  if (runtime === undefined) {
    return yield* new SecurityCheckError({ detail: "No JeonGu server is running from this home." });
  }
  // The settings were read under the installed policy, which a running server loads on restart.
  const installed = yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy);
  if (runtime.managedPolicy?.fingerprint !== installed?.fingerprint) {
    return yield* new SecurityCheckError({
      detail: "The server did not load the installed managed policy. Restart it.",
    });
  }
  return yield* verifyRunningServer(runtime, yield* readQualificationReceipt(stateDir), {
    // Not the state folder: --base-dir can put that inside a repository.
    cwd: path.parse(stateDir).root,
    env: { ...(yield* hostRuntimeEnvironment), PATH: yield* callerPath() },
  });
});
