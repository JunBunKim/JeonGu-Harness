import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** Agents' shells carry their thread's id. So do the app's own terminals, where the owner types. */
export const inOwnerShell = Effect.map(
  HostProcess.Environment,
  (env) => !env.T3CODE_THREAD_ID?.trim() || env.TERM_PROGRAM === "t3code",
);
