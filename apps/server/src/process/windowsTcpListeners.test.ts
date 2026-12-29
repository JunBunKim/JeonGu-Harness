import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProcessRunner from "../processRunner.ts";
import * as WindowsTcpListeners from "./windowsTcpListeners.ts";

const netstat = (tcp4: string, tcp6: string): ProcessRunner.ProcessRunner["Service"] => ({
  run: (input) =>
    Effect.succeed({
      stdout: input.args.includes("tcpv6") ? tcp6 : tcp4,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

it.effect("netstat keeps LAN listeners only for callers that ask for every address", () =>
  Effect.gen(function* () {
    const runner = netstat(
      "  TCP  127.0.0.1:1  0.0.0.0:0  LISTENING  7\r\n  TCP  192.168.1.5:2  0.0.0.0:0  LISTENING  7\r\n" +
        "  TCP  0.0.0.0:3  0.0.0.0:0  LISTENING  7\r\n  TCP  192.168.1.5:4  1.1.1.1:443  ESTABLISHED  7\r\n",
      "  TCP  [::]:5  [::]:0  LISTENING  7\r\n  TCP  [fe80::1%12]:6  [::]:0  LISTENING  7\r\n",
    );
    const summary = (rows: ReadonlyArray<WindowsTcpListeners.WindowsTcpListener> | null) =>
      rows?.map(({ address, port }) => `${address} ${port}`);
    expect(
      summary(yield* WindowsTcpListeners.queryAllWindowsTcpListeners(runner, "netstat.exe")),
    ).toEqual(["127.0.0.1 1", "192.168.1.5 2", "0.0.0.0 3", ":: 5", "fe80::1 6"]);
    expect(
      summary(yield* WindowsTcpListeners.queryWindowsTcpListeners(runner, "netstat.exe")),
    ).toEqual(["127.0.0.1 1", "0.0.0.0 3", ":: 5"]);

    // The preview scanner still lists the rows it can read.
    const garbled = netstat(
      "  TCP  ???:2  0.0.0.0:0  LISTENING  7\r\n  TCP  127.0.0.1:1  0.0.0.0:0  A L\u00c9COUTE  7\r\n",
      "",
    );
    expect(
      summary(yield* WindowsTcpListeners.queryWindowsTcpListeners(garbled, "netstat.exe")),
    ).toEqual(["127.0.0.1 1"]);
    expect(
      yield* WindowsTcpListeners.queryAllWindowsTcpListeners(garbled, "netstat.exe"),
    ).toBeNull();
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);
