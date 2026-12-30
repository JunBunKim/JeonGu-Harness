import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Arr from "effect/Array";

import type { ManagedProviders } from "./managedProviders.ts";

/**
 * What `--untrusted` takes away, laid over the administrator's policy, if any. Going through the
 * policy reaches every place that already enforces one, whatever the settings file holds.
 * Undefined when that policy accepts only remote clients: an untrusted server never does.
 */
export const withUntrustedRestrictions = (
  installed: ManagedPolicyDocument | undefined,
): ManagedPolicyDocument | undefined => {
  const allowed = installed?.limits?.clients ?? (["desktop", "local-browser"] as const);
  const clients = allowed.filter((client) => client !== "remote");
  if (!Arr.isReadonlyArrayNonEmpty(clients)) return undefined;
  return {
    ...(installed ?? { schemaVersion: 1, organization: "Untrusted mode" }),
    settings: {
      ...installed?.settings,
      worktreeSubmodules: { value: "none", locked: true },
      // The default folder is inside the session's own data folder.
      worktreesDirectory: { value: "", locked: true },
    },
    limits: {
      ...installed?.limits,
      clients,
      connect: false,
      linkedEnvironments: false,
      telemetry: false,
      worktreeLayoutCommands: false,
    },
  };
};

/** Hides variables the session decides from provider instances and refuses saving new ones. */
export const withoutProtectedVariables = (
  providers: ManagedProviders,
  platform: NodeJS.Platform,
): ManagedProviders => ({
  ...providers,
  applyLimits: (settings) => {
    const limited = providers.applyLimits(settings);
    const instances = Object.entries(limited.providerInstances);
    const holdsProtected = instances.some(([, { environment }]) =>
      environment?.some(({ name }) => HostProcess.isUntrustedProtectedEnvName(name, platform)),
    );
    if (!holdsProtected) return limited;
    const providerInstances = Object.fromEntries(
      instances.map(([id, { environment = [], ...instance }]) => [
        id,
        {
          ...instance,
          environment: environment.filter(
            (v) => !HostProcess.isUntrustedProtectedEnvName(v.name, platform),
          ),
        },
      ]),
    ) as ServerSettings["providerInstances"];
    return { ...limited, providerInstances };
  },
  vetWrite: (current, next) => {
    for (const [id, instance] of Object.entries(next.providerInstances)) {
      const stored = Object.entries(current.providerInstances).find(([key]) => key === id)?.[1];
      const added = instance.environment?.find(
        (variable) =>
          HostProcess.isUntrustedProtectedEnvName(variable.name, platform) &&
          !stored?.environment?.some((it) => JSON.stringify(it) === JSON.stringify(variable)),
      );
      if (added !== undefined) {
        return { _tag: "Locked", path: `providerInstances.${id}.environment.${added.name}` };
      }
    }
    return providers.vetWrite(current, next);
  },
});
