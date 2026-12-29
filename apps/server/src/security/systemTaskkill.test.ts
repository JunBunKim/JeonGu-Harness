// oxlint-disable effecttsgo/node-builtin-import -- Records what the spawner starts, for real.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { isProcessAlive } from "../serverRuntimeState.ts";
import { layerSystemTaskkill } from "./systemTaskkill.ts";

// Other platforms signal a process without starting a program.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "stops a process with the system's taskkill, whatever the caller's PATH holds",
  () => {
    const started: Array<{ command: string; options: NodeChildProcess.SpawnOptions }> = [];
    const { SystemRoot = "" } = HostProcess.Environment.defaultValue();
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pid = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
          );
          assert.isTrue(isProcessAlive(child.pid));
          return child.pid;
        }),
      );
      assert.isFalse(isProcessAlive(pid));

      const system32 = `${SystemRoot}\\System32\\`;
      const [, killer] = started;
      assert.strictEqual(killer?.command, `${system32}taskkill.exe`);
      assert.strictEqual(killer?.options.cwd, system32);
      assert.deepEqual(killer?.options.env, { SystemRoot, PATH: system32 });
    }).pipe(
      Effect.provide(
        layerSystemTaskkill((command, args, options) => {
          started.push({ command, options });
          return NodeChildProcess.spawn(command, args, options);
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.provideService(HostProcess.Environment, {
        SystemRoot,
        PATH: "C:\\repo\\bin",
        GITHUB_TOKEN: "stand-in-secret",
      }),
    );
  },
);
