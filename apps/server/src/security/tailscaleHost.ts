import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { type HostRead, readProcessNames } from "./processInspection.ts";
import { findSafeExecutable } from "./untrustedPath.ts";

const POSIX_INSTALL_PATHS: Partial<Record<NodeJS.Platform, ReadonlyArray<string>>> = {
  darwin: [
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ],
  linux: ["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"],
};

const installPaths = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") return POSIX_INSTALL_PATHS[platform] ?? [];
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  return [env.ProgramFiles, env["ProgramFiles(x86)"]].flatMap((folder) =>
    folder ? [path.join(folder, "Tailscale", "tailscale.exe")] : [],
  );
});

/** Tailscale's own command: where installers put it, else on `scrubbedPath`; null when in neither. */
export const findTailscaleCli = Effect.fn("tailscaleHost.findCli")(function* (
  scrubbedPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const candidate of yield* installPaths) {
    // Links count here: Homebrew's is one, and a repository controls none of these folders.
    const installed = yield* fs.stat(candidate).pipe(
      Effect.map(({ type }) => type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (installed) return candidate;
  }
  return yield* findSafeExecutable(scrubbedPath, "tailscale");
});

/** Tailscale as installed on this computer. */
export const TailscaleHost = Context.Reference<{
  readonly findCli: (
    scrubbedPath: string,
  ) => Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path>;
  readonly processNames: HostRead<ReadonlyArray<string> | null>;
  /** Only asked on Linux. */
  readonly daemonSocketExists: HostRead<boolean>;
}>("t3/security/tailscaleHost/TailscaleHost", {
  defaultValue: () => ({
    findCli: findTailscaleCli,
    processNames: readProcessNames,
    daemonSocketExists: Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.exists("/var/run/tailscale/tailscaled.sock"),
    ),
  }),
});

// The macOS app runs its daemon as an extension. NixOS wraps the program and changes its name.
const DAEMON_NAME = /tailscaled|^ipnextension$|^io\.tailscale\./i;

/** Whether Tailscale's daemon runs here; "unknown" when it could be running unseen. */
export const tailscaleDaemonState = Effect.gen(function* () {
  const host = yield* TailscaleHost;
  const names = yield* host.processNames;
  if (names === null) return "unknown";
  if (names.some((name) => DAEMON_NAME.test(name))) return "running";
  if ((yield* HostProcess.Platform) !== "linux") return "absent";
  // A container can share a daemon's socket without seeing its process.
  return (yield* host.daemonSocketExists) ? "running" : "absent";
}).pipe(
  Effect.orElseSucceed(() => "unknown" as const),
  Effect.withSpan("tailscaleHost.daemonState"),
);
