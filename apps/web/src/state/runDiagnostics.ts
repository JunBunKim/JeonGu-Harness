import { useAtomValue } from "@effect/atom-react";
import {
  createRunDiagnosticsAtoms,
  type RunDiagnosticsSessionAccess,
} from "@t3tools/client-runtime/work/run-diagnostics";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentConnected, useEnvironmentConnectedWithConfig } from "./environments";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

const { accessAtom, lookupClient } = createRunDiagnosticsAtoms(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);

export const runDiagnosticsClient = lookupClient(appAtomRegistry);

export interface RunDiagnosticsAccess extends RunDiagnosticsSessionAccess {
  readonly connected: boolean;
}

/**
 * Follows one environment's grants, server and session, so a change of any drops what it showed.
 * Another environment's say nothing about it, and one this client never joined is hidden.
 */
export function useRunDiagnosticsAccess(environmentId: EnvironmentId | null): RunDiagnosticsAccess {
  const access = useAtomValue(accessAtom(environmentId));
  const connected = useEnvironmentConnected(environmentId);
  return { ...access, connected };
}

/** Whether Settings can open this very environment's diagnostics for this viewer. */
export function useOpensEnvironmentDiagnostics(environmentId: EnvironmentId): boolean {
  const permitted = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const configured = useEnvironmentConnectedWithConfig(environmentId);
  return permitted && configured;
}
