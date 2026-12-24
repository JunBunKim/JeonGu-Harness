import {
  NO_RUN_DIAGNOSTICS,
  type RunDiagnosticsAvailability,
  type RunDiagnosticsLookupClient,
} from "@t3tools/client-runtime/work/run-diagnostics";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";

import { useEnvironmentConnected, useEnvironmentConnectedWithConfig } from "./environments";
import { readEnvironmentScope, useEnvironmentScope } from "./session";

/** Both grants together: diagnostics name runs, so neither one is enough on its own. */
const readsDiagnostics = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
  readEnvironmentScope(environmentId, AuthDiagnosticsReadScope);

/**
 * The seam for the server's scoped run query. Until a server offers it, an authorized viewer reads
 * "Server upgrade required" and no request leaves the client.
 */
export const runDiagnosticsClient: RunDiagnosticsLookupClient = {
  availability: (environmentId) =>
    readsDiagnostics(environmentId) ? NO_RUN_DIAGNOSTICS.availability(environmentId) : "hidden",
  lookup: NO_RUN_DIAGNOSTICS.lookup,
};

export interface RunDiagnosticsAccess {
  readonly availability: RunDiagnosticsAvailability;
  readonly connected: boolean;
}

/**
 * Follows one environment's grants and connection, so losing either drops what it showed. Another
 * environment's say nothing about it, and one this client never joined is hidden.
 */
export function useRunDiagnosticsAccess(environmentId: EnvironmentId | null): RunDiagnosticsAccess {
  const orchestration = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const diagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const connected = useEnvironmentConnected(environmentId);
  return {
    availability:
      environmentId !== null && orchestration && diagnostics
        ? runDiagnosticsClient.availability(environmentId)
        : "hidden",
    connected,
  };
}

/** Whether Settings can open this very environment's diagnostics for this viewer. */
export function useOpensEnvironmentDiagnostics(environmentId: EnvironmentId): boolean {
  const permitted = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const configured = useEnvironmentConnectedWithConfig(environmentId);
  return permitted && configured;
}
