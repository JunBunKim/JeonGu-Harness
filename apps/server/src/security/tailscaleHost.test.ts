// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a junction.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import { findTailscaleCli, tailscaleDaemonState, TailscaleHost } from "./tailscaleHost.ts";

// The other platforms install to fixed folders this test could not write to.
it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "takes the installed command before one on PATH, and never one behind a link",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-" }));
      const installed = path.join(root, "Program Files", "Tailscale", "tailscale.exe");
      const other = path.join(root, "other", "tailscale.exe");
      for (const file of [installed, other]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const link = path.join(root, "link");
      yield* Effect.promise(() => NodeFSP.symlink(path.dirname(other), link, "junction"));
      const find = (scrubbedPath: string, programFiles?: string) =>
        findTailscaleCli(scrubbedPath).pipe(
          Effect.provideService(HostProcess.Environment, { "ProgramFiles(x86)": programFiles }),
        );
      const onPath = path.dirname(other);
      assert.strictEqual(yield* find(onPath, path.join(root, "Program Files")), installed);
      assert.strictEqual(yield* find(onPath), other);
      assert.isNull(yield* find(link));
      assert.isNull(yield* find(""));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("trusts a Linux process list without the daemon only when its socket is gone too", () =>
  Effect.gen(function* () {
    const host = yield* TailscaleHost;
    const state = (
      socket: "present" | "absent" | "unreadable",
      platform: NodeJS.Platform = "linux",
    ) =>
      tailscaleDaemonState.pipe(
        Effect.provideService(TailscaleHost, {
          ...host,
          processNames: Effect.succeed(["systemd", "node"]),
        }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(
          FileSystem.layerNoop({
            exists: (file) =>
              socket === "unreadable"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "exists",
                    }),
                  )
                : Effect.succeed(
                    socket === "present" && file === "/var/run/tailscale/tailscaled.sock",
                  ),
          }),
        ),
      );
    assert.strictEqual(yield* state("absent"), "absent");
    assert.strictEqual(yield* state("present"), "running");
    assert.strictEqual(yield* state("unreadable"), "unknown");
    assert.strictEqual(yield* state("present", "darwin"), "absent");
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
