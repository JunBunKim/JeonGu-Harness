import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const jeonguModeGet = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:jeongu-mode:get",
  tag: WS_METHODS.jeonguModeGet,
  staleTimeMs: 0,
  idleTtlMs: 5 * 60_000,
});

export const jeonguModeSet = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:jeongu-mode:set",
  tag: WS_METHODS.jeonguModeSet,
});
