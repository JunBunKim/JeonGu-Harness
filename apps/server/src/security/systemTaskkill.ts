// oxlint-disable effecttsgo/node-builtin-import -- The spawner takes the function that starts a process.
import * as NodeChildProcess from "node:child_process";

import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
) => NodeChildProcess.ChildProcess;

/**
 * A spawner that stops processes on Windows with the system's own `taskkill`. The default one looks
 * it up on the caller's PATH, which can lead into an untrusted repository.
 */
export const layerSystemTaskkill = (spawn: Spawn = NodeChildProcess.spawn) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const windows = yield* HostProcess.isWindows;
      const hostEnv = yield* HostProcess.Environment;
      const system32 = windowsSystem32Path(hostEnv, "");
      return NodeChildProcessSpawner.layerWithSpawn((command, args, options) =>
        windows && command === "taskkill"
          ? spawn(windowsSystem32Path(hostEnv, "taskkill.exe"), args, {
              ...options,
              cwd: system32,
              env: { SystemRoot: hostEnv.SystemRoot, PATH: system32 },
            })
          : spawn(command, args, options),
      );
    }),
  );
