// oxlint-disable effecttsgo/node-builtin-import -- invokes real cmd /c / sh -c with spaces in paths
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Hook from "./antigravityInterrogateHook.ts";

const win = HostProcess.Platform.defaultValue() === "win32";
const runHook = (cmd: string, env: NodeJS.ProcessEnv, input: string) =>
  NodeChildProcess.spawnSync(win ? "cmd.exe" : "/bin/sh", [win ? "/c" : "-c", cmd], {
    input,
    encoding: "utf8",
    env,
    windowsVerbatimArguments: win,
  });

it.effect("materializes <60-LOC guard, merges hooks.json idempotently, and runs via shell", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "jeongu guard " });
    const at = (...p: ReadonlyArray<string>) => path.join(root, ...p);
    const hooksPath = at("gemini home", "config", "hooks.json");
    yield* fs.makeDirectory(at("exec dir"), { recursive: true });
    yield* fs.makeDirectory(path.dirname(hooksPath), { recursive: true });
    const exe = yield* HostProcess.ExecutablePath;
    const execCopy = at("exec dir", path.basename(exe));
    yield* fs.copyFile(exe, execCopy);
    yield* fs.writeFileString(hooksPath, '{"custom-hook":{"enabled":true}}');
    const opts = {
      stateDir: at("state dir"),
      geminiHome: at("gemini home"),
      platform: yield* HostProcess.Platform,
      nodeExecutablePath: execCopy,
    };
    const { guardScriptPath } = yield* Hook.ensureAntigravityInterrogateHook(opts);
    const src = yield* fs.readFileString(guardScriptPath);
    expect([src.trim().split("\n").length < 60, /from\s+["'](?!node:)/.test(src)]).toEqual([
      true,
      false,
    ]);
    const saved = yield* fs.readFileString(hooksPath);
    yield* Hook.ensureAntigravityInterrogateHook(opts);
    expect(yield* fs.readFileString(hooksPath)).toBe(saved);
    type Entry = { PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    const parsed = JSON.parse(saved) as Record<string, Entry>;
    const pre = parsed[Hook.JEONGU_ANTIGRAVITY_HOOK_NAME]!.PreToolUse![0]!;
    expect([parsed["custom-hook"], pre.matcher]).toEqual([{ enabled: true }, "*"]);
    const cmd = pre.hooks[0]!.command;
    const statePath = at("state dir", Hook.JEONGU_INTERROGATE_STATE_FILENAME);
    yield* fs.writeFileString(statePath, '{"threads":{"plan":true,"norm":false}}');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [Hook.JEONGU_INTERROGATE_STATE_ENV]: statePath,
    };
    const check = (tid: string | undefined, name: string, args: Record<string, unknown> = {}) => {
      const { T3CODE_THREAD_ID: _ignored, ...cleanEnv } = env;
      const r = runHook(
        cmd,
        tid === undefined ? cleanEnv : { ...cleanEnv, T3CODE_THREAD_ID: tid },
        JSON.stringify({ toolCall: { id: "t1", name, args } }),
      );
      expect(r.status, r.stderr ?? "").toBe(0);
      const parsedOut = JSON.parse((r.stdout ?? "").trim()) as { decision?: string };
      return parsedOut.decision ?? "pass";
    };
    for (const t of "read_file read_resource list_resources search_web ask_question update_steps tool_search".split(
      " ",
    )) {
      expect(check("plan", t), t).toBe("pass");
    }
    for (const t of "write_file edit_file run_command swarm run_workflow".split(" ")) {
      expect(check("plan", t), t).toBe("deny");
    }
    expect([
      check("plan", "manage_task", { Action: "list" }),
      check("plan", "manage_task", { Action: "status" }),
      check("plan", "manage_task", { Action: "kill" }),
      check("plan", "call_mcp_tool", { ServerName: "t3-code" }),
      check("plan", "call_mcp_tool", { ServerName: "other" }),
      check("plan", "invoke_subagent", { TypeName: "research" }),
      check("plan", "invoke_subagent", { TypeName: "self" }),
      check("norm", "write_file"),
      check(undefined, "write_file"),
    ]).toEqual(["pass", "pass", "deny", "pass", "deny", "pass", "deny", "pass", "pass"]);
    yield* fs.writeFileString(statePath, "{bad");
    const bad = runHook(cmd, { ...env, T3CODE_THREAD_ID: "plan" }, "{}");
    expect([bad.status, JSON.parse((bad.stdout ?? "").trim())]).toEqual([0, { decision: "deny" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
