// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a junction.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { findTailscaleCli } from "./tailscaleHost.ts";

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
