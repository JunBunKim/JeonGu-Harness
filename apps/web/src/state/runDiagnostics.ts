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

/** Follows the grants, so losing one hides the control and drops what it showed. */
export function useRunDiagnosticsAvailability(
  environmentId: EnvironmentId | null,
): RunDiagnosticsAvailability {
  const orchestration = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const diagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  return environmentId !== null && orchestration && diagnostics
    ? runDiagnosticsClient.availability(environmentId)
    : "hidden";
}
