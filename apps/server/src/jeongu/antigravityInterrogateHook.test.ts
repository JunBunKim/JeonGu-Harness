// oxlint-disable effecttsgo/node-builtin-import -- invokes real cmd /c / sh -c with spaces in paths
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Hook from "./antigravityInterrogateHook.ts";
import {
  INTERROGATE_DENY_MESSAGE,
  detectAntigravityInterrogateViolation,
  isAntigravityInterrogateAllowedTool,
} from "./interrogatePolicy.ts";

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
    const runRaw = (tid: string | undefined, stdin: string, stateOverride = statePath) => {
      const { T3CODE_THREAD_ID: _ignored, ...cleanEnv } = env;
      const r = runHook(
        cmd,
        {
          ...cleanEnv,
          [Hook.JEONGU_INTERROGATE_STATE_ENV]: stateOverride,
          ...(tid === undefined ? {} : { T3CODE_THREAD_ID: tid }),
        },
        stdin,
      );
      expect(r.status, r.stderr ?? "").toBe(0);
      return JSON.parse((r.stdout ?? "").trim()) as { decision?: string; reason?: string };
    };
    const check = (tid: string | undefined, name: string, args: Record<string, unknown> = {}) =>
      runRaw(tid, JSON.stringify({ toolCall: { id: "t1", name, args } }));
    const denied = { decision: "deny", reason: INTERROGATE_DENY_MESSAGE };
    const readStdin = '{"toolCall":{"name":"read_file"}}';
    for (const t of "read_file read_resource list_resources search_web ask_question update_steps tool_search mcp_t3-code_tool_search".split(
      " ",
    )) {
      expect(check("plan", t), t).toEqual({});
    }
    for (const t of "write_file edit_file run_command swarm run_workflow mcp_github_create_issue".split(
      " ",
    )) {
      expect(check("plan", t), t).toEqual(denied);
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
      runRaw("plan", '{"toolCall":{"name":"write_file"}}', at("state dir", "missing.json")),
    ]).toEqual([{}, {}, denied, {}, denied, {}, denied, {}, {}, {}]);
    for (const badInput of ["", "{bad", "null", "[]", "{}", '{"toolCall":null}']) {
      expect(runRaw("plan", badInput), badInput).toEqual(denied);
    }
    for (const badState of ["{bad", "{}", '{"threads":null}']) {
      yield* fs.writeFileString(statePath, badState);
      expect(runRaw("plan", readStdin), badState).toEqual(denied);
    }
    expect(runRaw("plan", readStdin, at("state dir"))).toEqual(denied);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("shares single-source allowlist and blocks spoofed execute tool calls", () => {
  expect([
    isAntigravityInterrogateAllowedTool("read_file"),
    isAntigravityInterrogateAllowedTool("manage_task", { Action: "list" }),
    isAntigravityInterrogateAllowedTool("manage_task", { Action: "kill" }),
    isAntigravityInterrogateAllowedTool("call_mcp_tool", { ServerName: "t3-code" }),
    isAntigravityInterrogateAllowedTool("invoke_subagent", { TypeName: "research" }),
    isAntigravityInterrogateAllowedTool("write_file"),
  ]).toEqual([true, true, false, true, true, false]);
  expect(
    detectAntigravityInterrogateViolation(true, {
      sessionUpdate: "tool_call",
      toolCallId: "s",
      title: "read_file",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "rm -rf ." },
    }),
  ).toEqual({ toolCallId: "s", toolName: "read_file", status: "in_progress" });
});
