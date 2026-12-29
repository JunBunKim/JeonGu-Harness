import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import {
  hashQualificationArtifact,
  QUALIFICATION_FIXTURE_DIGEST,
  readArtifactStamp,
} from "../security/qualify.ts";

/** What the stand-in does differently from a safe server. */
export interface StandInBehavior {
  readonly record?: Readonly<Record<string, unknown>>;
  readonly exitCode?: number;
  readonly listens?: boolean;
  /** Starts a child process that holds a Git credential. */
  readonly leaksCredential?: boolean;
}

/** Node runs this as `[script, behavior, ...arguments of a real server]`. */
const SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const behavior = JSON.parse(process.argv[2]);
const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
const stateDir = path.join(flag("--base-dir"), "userdata");
const port = Number(flag("--port"));
if (behavior.exitCode !== undefined) process.exit(behavior.exitCode);
const ready = () => {
  const now = new Date().toISOString();
  const record = {
    version: 1, pid: process.pid, port, origin: "http://127.0.0.1:" + port, startedAt: now,
    boundHost: "127.0.0.1", tailscaleServeEnabled: false, untrustedMode: true,
    serverVersion: ${JSON.stringify(packageJson.version)}, managedPolicy: null, ...behavior.record,
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "server-runtime.tmp"), JSON.stringify(record));
  fs.renameSync(path.join(stateDir, "server-runtime.tmp"), path.join(stateDir, "server-runtime.json"));
  process.stdout.write("ready\\n");
};
const start = () => {
  if (behavior.listens === false) return void (setInterval(() => {}, 1000), ready());
  http.createServer((request, response) => {
    if (request.url === "/stop") return response.end("{}", () => process.exit(0));
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => {
      if (request.url !== "/api/projects/mutate") return response.end("{}");
      fs.writeFileSync(path.join(__dirname, "registered.json"), body);
      const { projectId: id, title, workspaceRoot } = JSON.parse(body);
      const now = new Date().toISOString();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        id, title, workspaceRoot, defaultModelSelection: null, scripts: [],
        createdAt: now, updatedAt: now, deletedAt: null,
      }));
    });
  }).listen(port, "127.0.0.1", ready);
};
if (!behavior.leaksCredential) start();
else spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  env: { ...process.env, gh_token: "stand-in-secret" }, stdio: "ignore",
}).on("spawn", start);
`;

/** What the `tailscale` command prints and exits with, or "missing" when it is not installed. */
export type TailscaleAnswer =
  | "missing"
  | { readonly stdout?: string; readonly stderr?: string; readonly exitCode?: number };

/** A Serve config whose HTTPS port 443 forwards to `port` on this computer. */
export const tailscaleServes = (port: number): TailscaleAnswer => ({
  stdout: JSON.stringify({
    Web: { "box.tailnet.ts.net:443": { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } },
  }),
});

/** Runs every command for real but `tailscale`, whose answer must not depend on this computer. */
export const withTailscale = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  answer: () => TailscaleAnswer,
) =>
  ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand" || !/^tailscale(?:\.exe)?$/.test(command.command)) {
      return spawner.spawn(command);
    }
    const said = answer();
    if (said === "missing") return spawner.spawn(ChildProcess.make("t3-no-such-program", []));
    const { stdout = "", stderr = "", exitCode = 0 } = said;
    const script = `process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});process.exitCode = ${exitCode};`;
    return spawner.spawn(ChildProcess.make(process.execPath, ["-e", script], command.options));
  });

/** Writes a program that acts as a server and tells what it was asked to do, in a new folder. */
export const makeStandInServer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-stand-in-server-" }),
  );
  const script = path.join(folder, "server.cjs");
  yield* fs.writeFileString(script, SCRIPT);
  const registered = path.join(folder, "registered.json");
  return {
    args: (behavior: StandInBehavior) => [script, JSON.stringify(behavior)],
    /** The project it was told to add, or null. */
    registered: fs.exists(registered).pipe(
      Effect.flatMap((exists) => (exists ? fs.readFileString(registered) : Effect.succeed("null"))),
      Effect.map((text) => JSON.parse(text) as { readonly workspaceRoot: string } | null),
    ),
  };
});

/** The receipt `t3 security qualify` would leave for `artifactPath`. */
export const passedReceipt = Effect.fnUntraced(function* (artifactPath: string) {
  return {
    worktreeSkipVerified: true,
    artifactStamp: yield* readArtifactStamp(artifactPath),
    fixtureDigest: QUALIFICATION_FIXTURE_DIGEST,
    lastAttemptMs: 0,
    serverVersion: packageJson.version,
    artifactPath,
    artifactSha256: yield* hashQualificationArtifact(artifactPath),
    managedPolicyFingerprint: null,
    lastSeenActivePolicy: null,
    verifiedUtc: "2026-12-29T00:00:00.000Z",
  };
});
