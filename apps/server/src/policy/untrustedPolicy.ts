import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Arr from "effect/Array";

import { isUntrustedCredentialName } from "../security/untrustedMode.ts";
import type { ManagedProviders } from "./managedProviders.ts";

/**
 * What `--untrusted` takes away, laid over the administrator's policy, if any. Going through the
 * policy reaches every place that already enforces one, whatever the settings file holds.
 */
export const withUntrustedRestrictions = (
  installed: ManagedPolicyDocument | undefined,
): ManagedPolicyDocument => {
  const allowed = installed?.limits?.clients ?? (["desktop", "local-browser"] as const);
  const local = allowed.filter((client) => client !== "remote");
  return {
    ...(installed ?? { schemaVersion: 1, organization: "Untrusted mode" }),
    settings: { ...installed?.settings, worktreeSubmodules: { value: "none", locked: true } },
    limits: {
      ...installed?.limits,
      // A policy for remote clients only admits none on loopback, so that server refuses to bind.
      clients: Arr.isReadonlyArrayNonEmpty(local) ? local : allowed,
      connect: false,
      linkedEnvironments: false,
      telemetry: false,
      worktreeLayoutCommands: false,
    },
  };
};

/** Hides credentials saved on provider instances and refuses saving new ones. */
export const withoutInstanceCredentials = (providers: ManagedProviders): ManagedProviders => ({
  ...providers,
  applyLimits: (settings) => {
    const limited = providers.applyLimits(settings);
    const instances = Object.entries(limited.providerInstances);
    const holdsCredential = instances.some(([, { environment }]) =>
      environment?.some(({ name }) => isUntrustedCredentialName(name)),
    );
    if (!holdsCredential) return limited;
    const providerInstances = Object.fromEntries(
      instances.map(([id, { environment = [], ...instance }]) => [
        id,
        { ...instance, environment: environment.filter((v) => !isUntrustedCredentialName(v.name)) },
      ]),
    ) as ServerSettings["providerInstances"];
    return { ...limited, providerInstances };
  },
  vetWrite: (current, next) => {
    for (const [id, instance] of Object.entries(next.providerInstances)) {
      const stored = Object.entries(current.providerInstances).find(([key]) => key === id)?.[1];
      const added = instance.environment?.find(
        (variable) =>
          isUntrustedCredentialName(variable.name) &&
          !stored?.environment?.some((it) => JSON.stringify(it) === JSON.stringify(variable)),
      );
      if (added !== undefined) {
        return { _tag: "Locked", path: `providerInstances.${id}.environment.${added.name}` };
      }
    }
    return providers.vetWrite(current, next);
  },
});
