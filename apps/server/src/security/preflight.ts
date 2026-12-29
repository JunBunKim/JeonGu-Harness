import * as HostProcess from "@t3tools/shared/HostProcess";
import { tailscaleServeOffArgs } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  isQualifiedInstallation,
  readQualificationReceipt,
  resolveProcessQualificationTarget,
  verifyQualificationReceipt,
} from "./qualify.ts";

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
          detail: `The qualified build is ${receipt.appImagePath ?? receipt.artifactPath}, not ${build.appImagePath ?? build.artifactPath}. Run \`t3 security qualify\` with the build you use.`,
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

/** `t3 pair --tailscale` can publish a running server, which its record does not show. */
const refuseTailscaleRoutes = Effect.fn("preflight.refuseTailscaleRoutes")(function* ({
  address,
  port,
}: TcpListener) {
  // Tailscale's config names an IPv4-mapped address by its IPv4 one.
  const [, high, low] = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(address) ?? [];
  const host =
    high === undefined || low === undefined
      ? address
      : [high, low]
          .flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 255])
          .join(".");
  const [route] = yield* readActiveTailscaleRoutesTo({ host, port }).pipe(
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

/**
 * Fails unless the recorded server is the qualified build, answers only this computer, and holds no
 * Git credential in any of its processes. The operating system is asked about each, not the record.
 */
export const verifyRunningServer = Effect.fn("preflight.verifyRunningServer")(function* (
  runtime: PersistedServerRuntimeState,
  receipt: VerifiedReceipt,
) {
  const { pid, port, serverVersion, managedPolicy } = runtime;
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
  yield* Effect.forEach(listeners, refuseTailscaleRoutes, { discard: true });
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

/** Checks the everyday server only. It never looks at a repository. */
export const runSecurityPreflight = Effect.fn("preflight.run")(function* () {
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
  return yield* verifyRunningServer(runtime, yield* readQualificationReceipt(stateDir));
});
