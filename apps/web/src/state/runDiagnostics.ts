import { useAtomValue } from "@effect/atom-react";
import {
  createRunDiagnosticsAtoms,
  type RunDiagnosticsAvailability,
} from "@t3tools/client-runtime/work/run-diagnostics";
import { AuthDiagnosticsReadScope, type EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentConnected, useEnvironmentConnectedWithConfig } from "./environments";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

const { availabilityAtom, lookupClient } = createRunDiagnosticsAtoms(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);

export const runDiagnosticsClient = lookupClient(appAtomRegistry);

export interface RunDiagnosticsAccess {
  readonly availability: RunDiagnosticsAvailability;
  readonly connected: boolean;
}

/**
 * Follows one environment's grants, server and connection, so losing any drops what it showed.
 * Another environment's say nothing about it, and one this client never joined is hidden.
 */
export function useRunDiagnosticsAccess(environmentId: EnvironmentId | null): RunDiagnosticsAccess {
  const availability = useAtomValue(availabilityAtom(environmentId));
  const connected = useEnvironmentConnected(environmentId);
  return { availability, connected };
}

/** Whether Settings can open this very environment's diagnostics for this viewer. */
export function useOpensEnvironmentDiagnostics(environmentId: EnvironmentId): boolean {
  const permitted = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const configured = useEnvironmentConnectedWithConfig(environmentId);
  return permitted && configured;
}
