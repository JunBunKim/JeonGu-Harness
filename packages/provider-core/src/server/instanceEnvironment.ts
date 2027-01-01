import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vendorCliInstallDirectories } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI T3 Code just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 * An untrusted server's PATH was scrubbed folder by folder, so nothing joins it.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  if (HostProcess.isEnvironmentSealed(yield* HostProcess.Environment)) return env;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return windows ? trimmed.toLowerCase() : trimmed;
  };
  const present = new Set(current.split(delimiter).map(normalize));
  const missing = vendorCliInstallDirectories({
    platform,
    home: yield* HostProcess.HomeDirectory,
    env: installEnv,
  }).filter((directory) => !present.has(normalize(directory)));
  if (missing.length === 0) return env;
  return { ...env, [key]: [current, ...missing].join(delimiter) };
});

export const STRIPPED_INHERITED_PROVIDER_ENV_KEYS = HostProcess.GIT_CREDENTIAL_ENV_NAMES;
const STRIPPED_INHERITED_PROVIDER_ENV_KEY_SET = new Set<string>(
  STRIPPED_INHERITED_PROVIDER_ENV_KEYS,
);

// Drivers keep these copies for the instance's lifetime, while the server re-reads its own PATH
// when a CLI is installed. An inherited PATH stays live so the instance finds that CLI too.
function followWindowsPath(copy: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv): void {
  const key = Object.keys(copy).find((name) => name.toUpperCase() === "PATH");
  if (key === undefined) return;
  Object.defineProperty(copy, key, {
    configurable: true,
    enumerable: true,
    get: () => source.PATH ?? source[key],
  });
}

function stripInheritedProviderSecretEnv(
  env: NodeJS.ProcessEnv,
  windows: boolean,
): NodeJS.ProcessEnv {
  // Removed keys stay as undefined so spawns with extendEnv drop them from process.env too.
  const scrubbed: NodeJS.ProcessEnv = { ...env };
  if (windows) {
    for (const inherited of Object.keys(scrubbed)) {
      if (STRIPPED_INHERITED_PROVIDER_ENV_KEY_SET.has(inherited.toUpperCase())) {
        scrubbed[inherited] = undefined;
      }
    }
    followWindowsPath(scrubbed, env);
  }
  for (const key of STRIPPED_INHERITED_PROVIDER_ENV_KEYS) {
    scrubbed[key] = undefined;
  }
  return scrubbed;
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  configured: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const windows = (yield* HostProcess.Platform) === "win32";
  // Commands the agent runs inherit this env; AppImage libraries would shadow the system's,
  // and ambient SSH agent sockets / GitHub tokens must not leak into provider children.
  const hostEnv = stripInheritedProviderSecretEnv(stripAppImageRuntimeEnv(baseEnv), windows);
  const mayOverride = yield* HostProcess.mayOverrideEnvironment;
  const environment = configured?.filter(({ name }) => mayOverride(name)) ?? [];
  if (environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    const isStrippedKey = STRIPPED_INHERITED_PROVIDER_ENV_KEY_SET.has(name);
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) {
          if (isStrippedKey) next[inherited] = undefined;
          else delete next[inherited];
        }
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") {
      if (isStrippedKey) next[name] = undefined;
      else delete next[name];
    } else {
      next[name] = expandHomeVariable(name, variable.value, home);
    }
  }
  if (windows && !environment.some((variable) => variable.name.toUpperCase() === "PATH")) {
    followWindowsPath(next, hostEnv);
  }
  return next;
});
